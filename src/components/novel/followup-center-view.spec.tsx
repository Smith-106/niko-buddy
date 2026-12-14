// @vitest-environment jsdom
/**
 * followup-center-view.spec — 跟进中心视图组件测试（jsdom）。
 * 覆盖：空态诚实面（followup-empty，不渲染任务/阻塞区）/ 返修分组与单条
 * 完成-忽略 / 阻塞队列 gate-优先级-blockedBy + 阻塞横幅 / 批量操作
 * （一键完成全部待处理、清空已解决含章节审查条目）/ 章节审查条目渲染与
 * 标记完成 / 磁盘装载（deps 注入）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import { findChapterFileByNumber } from "@/lib/novel/chapter"
import { buildBlockingQueue } from "@/lib/novel/director"
import { buildDashboardEvidenceSnapshot, diffLatestGateRetries } from "@/lib/novel/governance"
import {
  appendRunEvents,
  buildCorrectionLoopStats,
  createRunEventLedger,
  loadRunEventLedgerStore,
  type RunEventInput,
  type RunEventLedgerStoreDeps,
} from "@/lib/novel/pipeline"
import { useReviewStore, type NovelReviewEntry, type ReviewItem } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { FollowupCenterView } from "./followup-center-view"

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: vi.fn(async () => null),
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    buildBlockingQueue: vi.fn(actual.buildBlockingQueue),
  }
})

vi.mock("@/lib/novel/governance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance")>()
  return {
    ...actual,
    buildDashboardEvidenceSnapshot: vi.fn(actual.buildDashboardEvidenceSnapshot),
    diffLatestGateRetries: vi.fn(actual.diffLatestGateRetries),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    buildCorrectionLoopStats: vi.fn(actual.buildCorrectionLoopStats),
    // 默认委派真实实现；单个用例可覆盖以制造挂起
    loadRunEventLedgerStore: vi.fn(actual.loadRunEventLedgerStore),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async () => ""),
    writeFileAtomic: vi.fn(async () => undefined),
    listDirectory: vi.fn(async () => []),
    deleteFile: vi.fn(async () => undefined),
  }
})

const TS = "2026-09-16T00:00:00.000Z"

afterEach(() => {
  resetConfirmDialogForTests()
  cleanup()
})

beforeEach(() => {
  useReviewStore.setState({ items: [], novelReviewEntries: [] })
  useWikiStore.setState({
    project: null,
    activeView: "followUpCenter",
    pendingEditorHighlight: null,
    selectedFile: null,
    fileTree: [],
  })
  vi.mocked(findChapterFileByNumber).mockReset()
  vi.mocked(findChapterFileByNumber).mockResolvedValue(null)
  vi.mocked(readFile).mockReset()
  vi.mocked(readFile).mockResolvedValue("")
  vi.mocked(writeFileAtomic).mockReset()
  vi.mocked(writeFileAtomic).mockResolvedValue(undefined)
  vi.mocked(listDirectory).mockReset()
  vi.mocked(listDirectory).mockResolvedValue([])
  vi.mocked(deleteFile).mockReset()
  vi.mocked(deleteFile).mockResolvedValue(undefined)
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
    const { container } = render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    expect(screen.getByTestId("followup-blocking")).toBeTruthy()
    expect(screen.getByTestId("followup-blocked-banner").textContent).toContain("一致性")
    expect(screen.queryByTestId("followup-empty")).toBeNull()
    expect(container.querySelectorAll(".sr-only")).toHaveLength(0)

    const p0El = screen.getByTestId("followup-blocking-item-consistency")
    const p0 = p0El.textContent ?? ""
    expect(p0El.getAttribute("data-priority")).toBe("P0")
    expect(p0).toContain("第 1 关")
    expect(p0).toContain("设定一致性未通过")
    expect(p0).toContain("首要阻塞")

    const p1El = screen.getByTestId("followup-blocking-item-anti_ai")
    const p1 = p1El.textContent ?? ""
    expect(p1El.getAttribute("data-priority")).toBe("P1")
    expect(p1).toContain("第 2 关")
    expect(p1).toContain("去 AI 味检查未通过")
    expect(p1).toContain("需先解决「设定一致性」")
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

  it("空 options 返修项单条完成与一键完成均兜底 accept，并跳过已解决章节审查", () => {
    useReviewStore.setState({
      items: [
        { ...makeItem("item-no-opt", "无预设选项", false), options: [] },
        { ...makeItem("item-no-opt-all", "无选项一键完成", false), options: [] },
        makeItem("item-already-done", "已处理", true),
      ],
      novelReviewEntries: [makeEntry("entry-done-before", 6, true), makeEntry("entry-open-now", 7, false)],
    })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)

    fireEvent.click(screen.getByTestId("followup-resolve-item-no-opt"))
    expect(useReviewStore.getState().items.find((item) => item.id === "item-no-opt")?.resolvedAction).toBe("accept")

    fireEvent.click(screen.getByTestId("followup-resolve-all"))
    expect(useReviewStore.getState().items.find((item) => item.id === "item-no-opt-all")?.resolvedAction).toBe("accept")
    expect(useReviewStore.getState().novelReviewEntries.every((entry) => entry.resolved)).toBe(true)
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

  it("清空已解决保留未解决的章节审查（走 store 原子 action 单次更新）", () => {
    useReviewStore.setState({
      items: [makeItem("item-done", "已改错字", true)],
      novelReviewEntries: [makeEntry("entry-open", 2, false), makeEntry("entry-done", 4, true)],
    })
    render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)
    let storeNotifications = 0
    const unsub = useReviewStore.subscribe(() => {
      storeNotifications += 1
    })
    try {
      fireEvent.click(screen.getByTestId("followup-clear-resolved"))
    } finally {
      unsub()
    }
    const state = useReviewStore.getState()
    expect(storeNotifications).toBe(1)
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
  it("quality 门失败 → 文笔与质量中文 + 阻塞横幅（通过门不进队列）", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "pass"),
      gateRun(1, "anti_ai", "pass"),
      gateRun(2, "quality", "fail"),
    ])
    render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    const qualityItem = screen.getByTestId("followup-blocking-item-quality")
    expect(qualityItem.textContent).toContain("文笔与质量未通过")
    expect(qualityItem.textContent).toContain("第 3 关")
    expect(qualityItem.getAttribute("data-priority")).toBe("P2")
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

  it("章节文件读失败 → 原地展示章节打不开提示，且不切走 wiki 视图、不污染 selectedFile", async () => {
    vi.mocked(findChapterFileByNumber).mockResolvedValue("C:/book/第3章.md")
    vi.mocked(readFile).mockRejectedValue(new Error("read gone"))
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-badread", 3, false)] })
    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-badread"))
    await waitFor(() => {
      expect(screen.getByTestId("followup-open-note").textContent).toContain("章节打不开，没有跳到句子。")
    })
    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
    expect(useWikiStore.getState().pendingEditorHighlight).toBeNull()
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
    const { container } = render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)

    expect(container.querySelectorAll(".sr-only")).toHaveLength(0)
    expect(screen.getByTestId("followup-empty")).toBeTruthy()
    const statsBlock = screen.getByTestId("followup-loop-stats")
    expect(statsBlock.textContent).toContain("修复率 100%")
    expect(statsBlock.textContent).toContain("误报率 0%")
    expect(screen.getByTestId("followup-loop-totals").textContent).toContain(
      "累计未通过 1 次 · 已修复 1 次 · 误报 0 次 · 待处理 0 次",
    )
    expect(screen.getByTestId("followup-loop-gate-anti_ai").textContent).toContain("去 AI 味检查")
    expect(screen.getByTestId("followup-loop-gate-anti_ai").textContent).toContain("修复率 100%")
    expect(screen.getByTestId("followup-loop-gate-consistency").textContent).toContain("修复率 —")
    expect(screen.getByTestId("followup-loop-gate-quality").textContent).toContain("修复率 —")

    const diffsBlock = screen.getByTestId("followup-retry-diffs")
    expect(diffsBlock.textContent).toContain("最近复检变化对比（1）")
    const antiDiff = screen.getByTestId("followup-retry-diff-anti_ai").textContent ?? ""
    expect(antiDiff).toContain("去 AI 味检查")
    expect(antiDiff).toContain("未通过 → 通过（结果已变）")
    expect(antiDiff).toContain("分数 6.5 → 8（+1.5）")
    expect(antiDiff).toContain("记录 1 → 3（+2）")
    expect(antiDiff).toContain("换模型 model-a → model-b")
    expect(antiDiff).toContain("回放 replay-0 → replay-2")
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
    expect(statsText).toContain("修复率 0%")
    expect(statsText).toContain("误报率 33%")
    expect(screen.getByTestId("followup-loop-totals").textContent).toContain(
      "累计未通过 3 次 · 已修复 0 次 · 误报 1 次 · 待处理 1 次",
    )
    expect(screen.getByTestId("followup-loop-gate-consistency").textContent).toContain("误报率 100%")

    const consistencyDiff = screen.getByTestId("followup-retry-diff-consistency").textContent ?? ""
    expect(consistencyDiff).toContain("设定一致性")
    expect(consistencyDiff).toContain("未通过 → 通过（结果已变）")
    expect(consistencyDiff).not.toContain("分数")
    expect(consistencyDiff).toContain("记录 0 → 0（0）")
    expect(consistencyDiff).toContain("模型 —")
    expect(consistencyDiff).not.toContain("回放")

    const qualityDiff = screen.getByTestId("followup-retry-diff-quality").textContent ?? ""
    expect(qualityDiff).toContain("文笔与质量")
    expect(qualityDiff).toContain("未通过 → 未通过（结果未变）")
    expect(qualityDiff).toContain("分数 7.5 → 6（-1.5）")
    expect(qualityDiff).toContain("模型 model-q")
    expect(qualityDiff).toContain("回放 replay-q1 → replay-q2")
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
    expect(screen.getByTestId("followup-loop-totals").textContent).toContain(
      "累计未通过 1 次 · 已修复 0 次 · 误报 0 次 · 待处理 1 次",
    )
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

describe("REV2-007 切换项目时重置失败/加载/提示态", () => {
  it("项目 A 装载失败并存在 openNote 后切到健康项目 B → 重置 failed/openNote 并正常展示项目 B 账本", async () => {
    const projBLines = [gateRun(0, "consistency", "fail")].map((e) => JSON.stringify(e)).join("\n")
    const deps: RunEventLedgerStoreDeps = {
      readText: async (path) => {
        if (path.startsWith("C:/proj/broken")) throw new Error("proj A unreadable")
        if (path === "C:/proj/healthy/.novel/run-events.jsonl") return `${projBLines}\n`
        return null
      },
      appendText: async () => {},
    }
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-stale-note", 4, false)] })
    vi.mocked(findChapterFileByNumber).mockResolvedValue(null)

    const { rerender } = render(<FollowupCenterView projectPath="C:/proj/broken" deps={deps} />)
    expect(await screen.findByTestId("followup-ledger-failed")).toBeTruthy()

    // 在项目 A 触发一条 openNote
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-stale-note"))
    expect(await screen.findByTestId("followup-open-note")).toBeTruthy()

    // 切换到健康项目 B
    rerender(<FollowupCenterView projectPath="C:/proj/healthy" deps={deps} />)
    expect(await screen.findByTestId("followup-blocking")).toBeTruthy()
    expect(screen.getByTestId("followup-blocking-item-consistency")).toBeTruthy()
    expect(screen.queryByTestId("followup-ledger-failed")).toBeNull()
    expect(screen.queryByTestId("followup-open-note")).toBeNull()
  })

  it("项目 A 装载失败后切到空 projectPath → 清除 failed 并跳过磁盘装载", async () => {
    const readText = vi.fn(async () => {
      throw new Error("disk failure")
    })
    const deps: RunEventLedgerStoreDeps = { readText, appendText: async () => {} }
    const { rerender } = render(<FollowupCenterView projectPath="C:/proj/broken" deps={deps} />)
    expect(await screen.findByTestId("followup-ledger-failed")).toBeTruthy()
    expect(readText).toHaveBeenCalledTimes(1)

    rerender(<FollowupCenterView projectPath="" deps={deps} />)
    await waitFor(() => {
      expect(screen.queryByTestId("followup-ledger-failed")).toBeNull()
    })
    expect(screen.getByTestId("followup-empty")).toBeTruthy()
    expect(readText).toHaveBeenCalledTimes(1)
  })

  it("慢项目 A 异步抛错晚于快项目 B 完成 → 取消守卫丢弃过期错误，保留项目 B 状态", async () => {
    let rejectProjA: ((err: Error) => void) | undefined
    const projBLedger = appendRunEvents(createRunEventLedger(), [gateRun(0, "anti_ai", "fail")])
    vi.mocked(loadRunEventLedgerStore)
      .mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rejectProjA = rej
          }) as never,
      )
      .mockResolvedValueOnce(projBLedger)

    const { rerender } = render(<FollowupCenterView projectPath="C:/proj/slow-a" />)
    expect(screen.getByTestId("followup-loading")).toBeTruthy()

    rerender(<FollowupCenterView projectPath="C:/proj/fast-b" />)
    expect(await screen.findByTestId("followup-blocking-item-anti_ai")).toBeTruthy()

    rejectProjA?.(new Error("late failure from A"))
    await Promise.resolve()
    await Promise.resolve()

    expect(screen.queryByTestId("followup-ledger-failed")).toBeNull()
    expect(screen.getByTestId("followup-blocking-item-anti_ai")).toBeTruthy()
  })

  it("账本装载返回前全局激活项目已切换 → 项目新鲜度守卫拦住过期写回", async () => {
    let resolveLedger: ((value: ReturnType<typeof createRunEventLedger>) => void) | undefined
    vi.mocked(loadRunEventLedgerStore).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveLedger = res
        }) as never,
    )
    useWikiStore.setState({
      project: { path: "C:/proj/a", name: "A" } as never,
    })

    render(<FollowupCenterView projectPath="C:/proj/a" />)
    expect(screen.getByTestId("followup-loading")).toBeTruthy()

    // 模拟全局项目已切到 B，但旧请求刚返回
    useWikiStore.setState({
      project: { path: "C:/proj/b", name: "B" } as never,
    })
    resolveLedger?.(appendRunEvents(createRunEventLedger(), [gateRun(0, "consistency", "fail")]))
    await Promise.resolve()
    await Promise.resolve()

    expect(screen.queryByTestId("followup-blocking")).toBeNull()
    expect(screen.getByTestId("followup-loading")).toBeTruthy()
  })
})

describe("REV2-008 回到正文异常捕控、先查后切视图与过期请求守卫", () => {
  it("findChapterFileByNumber 抛错 → 原地显示错误提示，不切走视图、不改 selectedFile", async () => {
    vi.mocked(findChapterFileByNumber).mockRejectedValue(new Error("fs error"))
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-find-err", 5, false)] })
    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)

    fireEvent.click(screen.getByTestId("followup-entry-open-entry-find-err"))
    await waitFor(() => {
      expect(screen.getByTestId("followup-open-note").textContent).toContain("章节打不开，没有跳到句子。")
    })
    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
    expect(useWikiStore.getState().pendingEditorHighlight).toBeNull()
  })

  it("readFile 挂起期间全局项目切换 → post-await 守卫拦截，不切视图、不写 selectedFile 或 highlight", async () => {
    let resolveRead: ((content: string) => void) | undefined
    vi.mocked(findChapterFileByNumber).mockResolvedValue("C:/book-a/第3章.md")
    vi.mocked(readFile).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveRead = res
        }),
    )
    useWikiStore.setState({
      project: { path: "C:/book-a", name: "Book A" } as never,
      activeView: "followUpCenter",
      selectedFile: null,
      pendingEditorHighlight: null,
    })
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-proj-switch", 3, false)] })

    render(<FollowupCenterView projectPath="C:/book-a" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-proj-switch"))
    await waitFor(() => {
      expect(resolveRead).toBeDefined()
    })

    // 在 readFile 尚未返回前切走项目
    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
    useWikiStore.setState({ project: { path: "C:/book-b", name: "Book B" } as never })

    resolveRead?.("# 第三章\n\n第三章开头下雨。")
    await Promise.resolve()
    await Promise.resolve()

    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
    expect(useWikiStore.getState().pendingEditorHighlight).toBeNull()
  })

  it("findChapterFileByNumber 挂起期间卸载 → 晚归结果不污染 store", async () => {
    let resolveFind: ((path: string | null) => void) | undefined
    vi.mocked(findChapterFileByNumber).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveFind = res
        }),
    )
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-unmount", 3, false)] })

    const { unmount } = render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-unmount"))
    await waitFor(() => {
      expect(resolveFind).toBeDefined()
    })

    unmount()
    resolveFind?.("C:/book/第3章.md")
    await Promise.resolve()
    await Promise.resolve()

    expect(readFile).not.toHaveBeenCalled()
    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
  })

  it("连续点击两条章节审查条目 → 序号守卫保证后发起的请求胜出，早先慢请求不覆盖 highlight", async () => {
    let resolveFirstRead: ((content: string) => void) | undefined
    vi.mocked(findChapterFileByNumber)
      .mockResolvedValueOnce("C:/book/第1章.md")
      .mockResolvedValueOnce("C:/book/第2章.md")
    vi.mocked(readFile)
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveFirstRead = res
          }),
      )
      .mockResolvedValueOnce("# 第二章\n\n第二章关键句。")

    useReviewStore.setState({
      novelReviewEntries: [
        {
          ...makeEntry("entry-1", 1, false),
          results: [
            {
              severity: "error",
              type: "continuity",
              message: "一章问题",
              evidence: "第一章旧句",
              relatedMemory: "",
              suggestion: "",
            },
          ],
        },
        {
          ...makeEntry("entry-2", 2, false),
          results: [
            {
              severity: "error",
              type: "continuity",
              message: "二章问题",
              evidence: "第二章关键句",
              relatedMemory: "",
              suggestion: "",
            },
          ],
        },
      ],
    })

    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-1"))
    await waitFor(() => {
      expect(resolveFirstRead).toBeDefined()
    })

    fireEvent.click(screen.getByTestId("followup-entry-open-entry-2"))
    await waitFor(() => {
      expect(useWikiStore.getState().selectedFile).toBe("C:/book/第2章.md")
      expect(useWikiStore.getState().pendingEditorHighlight?.text).toBe("第二章关键句")
      expect(useWikiStore.getState().activeView).toBe("wiki")
    })

    // 第一条慢请求此时才返回：必须被 seq 守卫丢弃
    resolveFirstRead?.("# 第一章\n\n第一章旧句。")
    await Promise.resolve()
    await Promise.resolve()

    expect(useWikiStore.getState().selectedFile).toBe("C:/book/第2章.md")
    expect(useWikiStore.getState().pendingEditorHighlight?.text).toBe("第二章关键句")
  })

  it("readFile 挂起期间组件卸载后再抛错 → catch 分支守卫跳过 setOpenNote 不报错", async () => {
    let rejectRead: ((err: Error) => void) | undefined
    vi.mocked(findChapterFileByNumber).mockResolvedValue("C:/book/第3章.md")
    vi.mocked(readFile).mockImplementationOnce(
      () =>
        new Promise((_, rej) => {
          rejectRead = rej
        }),
    )
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-late-rej", 3, false)] })

    const { unmount } = render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-entry-open-entry-late-rej"))
    await waitFor(() => {
      expect(rejectRead).toBeDefined()
    })

    unmount()
    rejectRead?.(new Error("late read error"))
    await Promise.resolve()
    await Promise.resolve()

    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
  })

  it("初始无 store project 但 readFile 期间打开了另一项目 → 守卫拦截不写回", async () => {
    let resolveRead: ((content: string) => void) | undefined
    vi.mocked(findChapterFileByNumber).mockResolvedValue("C:/book-a/第3章.md")
    vi.mocked(readFile).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveRead = res
        }),
    )
    useReviewStore.setState({ novelReviewEntries: [makeEntry("entry-store-opened", 3, false)] })
    render(<FollowupCenterView projectPath="C:/book-a" ledger={createRunEventLedger()} />)

    fireEvent.click(screen.getByTestId("followup-entry-open-entry-store-opened"))
    await waitFor(() => {
      expect(resolveRead).toBeDefined()
    })

    useWikiStore.setState({ project: { path: "C:/book-z", name: "Book Z" } as never })
    resolveRead?.("# 第三章\n\n第三章开头下雨。")
    await Promise.resolve()
    await Promise.resolve()

    expect(useWikiStore.getState().activeView).toBe("followUpCenter")
    expect(useWikiStore.getState().selectedFile).toBeNull()
    expect(useWikiStore.getState().pendingEditorHighlight).toBeNull()
  })

  it("账本装载抛错前全局项目已切换 → 过期异常不触发 followup-ledger-failed", async () => {
    let rejectLedger: ((err: Error) => void) | undefined
    vi.mocked(loadRunEventLedgerStore).mockImplementationOnce(
      () =>
        new Promise((_, rej) => {
          rejectLedger = rej
        }) as never,
    )
    useWikiStore.setState({ project: { path: "C:/proj/a", name: "A" } as never })
    render(<FollowupCenterView projectPath="C:/proj/a" />)

    useWikiStore.setState({ project: { path: "C:/proj/b", name: "B" } as never })
    rejectLedger?.(new Error("stale fail"))
    await Promise.resolve()
    await Promise.resolve()

    expect(screen.queryByTestId("followup-ledger-failed")).toBeNull()
  })

  it("REV2-036: 返修 store 变更重渲染时不重复扫描账本派生函数（useMemo 命中）", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      gateRun(0, "consistency", "fail"),
      actionEvent(1, "retry"),
      gateRun(2, "consistency", "pass"),
    ])
    vi.mocked(buildDashboardEvidenceSnapshot).mockClear()
    vi.mocked(buildBlockingQueue).mockClear()
    vi.mocked(buildCorrectionLoopStats).mockClear()
    vi.mocked(diffLatestGateRetries).mockClear()

    render(<FollowupCenterView projectPath="C:/book" ledger={ledger} />)

    expect(buildDashboardEvidenceSnapshot).toHaveBeenCalledTimes(1)
    expect(buildBlockingQueue).toHaveBeenCalledTimes(1)
    expect(buildCorrectionLoopStats).toHaveBeenCalledTimes(1)
    const initialRetryDiffCalls = vi.mocked(diffLatestGateRetries).mock.calls.length
    expect(initialRetryDiffCalls).toBeGreaterThan(0)

    // 多次触发 review-store 状态变化导致组件重渲染，账本未变故不应重算
    act(() => {
      useReviewStore.getState().addItem({
        type: "suggestion",
        title: "润色开篇",
        description: "精简前两段",
        options: [{ label: "接受", action: "accept" }],
      })
    })
    act(() => {
      useReviewStore.getState().addNovelReviewEntry(makeEntry("memo-entry-1", 4, false))
    })

    expect(buildDashboardEvidenceSnapshot).toHaveBeenCalledTimes(1)
    expect(buildBlockingQueue).toHaveBeenCalledTimes(1)
    expect(buildCorrectionLoopStats).toHaveBeenCalledTimes(1)
    expect(diffLatestGateRetries).toHaveBeenCalledTimes(initialRetryDiffCalls)
  })

  it("REV2-036: 点击一键完成全部待处理仅触发 1 次原子 review-store 通知", () => {
    useReviewStore.setState({
      items: [
        {
          id: "b-1",
          type: "suggestion",
          title: "建议一",
          description: "desc",
          options: [{ label: "接受", action: "accept" }],
          resolved: false,
          createdAt: 1,
        },
        {
          id: "b-2",
          type: "duplicate",
          title: "重复二",
          description: "desc",
          options: [{ label: "合并", action: "merge" }],
          resolved: false,
          createdAt: 2,
        },
        {
          id: "b-contra",
          type: "contradiction",
          title: "矛盾保留",
          description: "desc",
          options: [{ label: "修复", action: "fix" }],
          resolved: false,
          createdAt: 3,
        },
      ],
      novelReviewEntries: [
        makeEntry("e-1", 1, false),
        makeEntry("e-2", 2, false),
      ],
    })

    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)

    let notifications = 0
    const unsub = useReviewStore.subscribe(() => {
      notifications += 1
    })
    try {
      fireEvent.click(screen.getByTestId("followup-resolve-all"))
    } finally {
      unsub()
    }

    expect(notifications).toBe(1)
    const state = useReviewStore.getState()
    expect(state.items.find((i) => i.id === "b-1")?.resolved).toBe(true)
    expect(state.items.find((i) => i.id === "b-2")?.resolvedAction).toBe("merge")
    expect(state.items.find((i) => i.id === "b-contra")?.resolved).toBe(false)
    expect(state.novelReviewEntries.every((e) => e.resolved)).toBe(true)
  })
})

describe("REV2-058 原型键安全查找（CWE-1321）", () => {
  it("账本含 gate=constructor / status=toString 等原型键事件时安全忽略，不渲染函数对象", () => {
    const ledger = appendRunEvents(createRunEventLedger(), [
      {
        seq: 0,
        eventId: "gate-run:0:proto",
        ts: TS,
        kind: "gate-run",
        actor: "system",
        payload: { gate: "constructor", status: "toString" },
      },
      {
        seq: 1,
        eventId: "gate-run:1:proto",
        ts: TS,
        kind: "gate-run",
        actor: "system",
        payload: { gate: "__proto__", status: "valueOf" },
      },
    ])
    const { container } = render(<FollowupCenterView projectPath="test-proj" ledger={ledger} />)
    expect(screen.getByTestId("followup-empty")).toBeTruthy()
    expect(container.textContent).not.toContain("function ")
    expect(container.textContent).not.toContain("[native code]")
  })

  it("即使上游返回 gate=constructor / blockedBy=valueOf / status=toString / item.type=toString 仍安全降级为字符串回退", () => {
    type SnapshotResult = ReturnType<typeof buildDashboardEvidenceSnapshot>
    type BlockingResult = ReturnType<typeof buildBlockingQueue>
    type LoopStatsResult = ReturnType<typeof buildCorrectionLoopStats>
    type RetryDiffResult = NonNullable<ReturnType<typeof diffLatestGateRetries>>

    const protoGate = "constructor" as unknown as SnapshotResult["cards"][number]["gate"]
    const protoBlocker = "valueOf" as unknown as NonNullable<BlockingResult[number]["blockedBy"]>

    vi.mocked(buildDashboardEvidenceSnapshot).mockReturnValueOnce({
      cards: [],
      gateEventCoverage: 1,
      promptLineageRate: null,
      budgetCost: { tokens: 0, wallclockMs: 0, calls: 0, eventsCounted: 0 },
      libraryHealth: [],
      blocked: true,
      blockingGate: protoGate,
    })
    vi.mocked(buildBlockingQueue).mockReturnValueOnce([
      {
        gate: protoGate,
        priority: 0,
        blockedBy: protoBlocker,
        evidenceCount: 2,
        replayId: null,
        ts: TS,
      },
    ])
    vi.mocked(buildCorrectionLoopStats).mockReturnValueOnce({
      gates: [
        {
          gate: protoGate,
          failRuns: 1,
          corrections: 0,
          falsePositives: 0,
          openFailRuns: 1,
          closureRate: 0,
          fpRate: 0,
        },
      ],
      totals: {
        failRuns: 1,
        corrections: 0,
        falsePositives: 0,
        openFailRuns: 1,
        closureRate: 0,
        fpRate: 0,
      },
    } satisfies LoopStatsResult)
    vi.mocked(diffLatestGateRetries).mockReturnValueOnce({
      gate: protoGate,
      before: {
        eventId: "gate-run:0:constructor",
        replayId: "rp-0",
        modelId: "m-1",
        status: "toString",
        score: null,
        ts: TS,
        evidenceCount: 1,
        findingsCount: null,
      },
      after: {
        eventId: "gate-run:1:constructor",
        replayId: "rp-1",
        modelId: "m-1",
        status: "__proto__",
        score: null,
        ts: TS,
        evidenceCount: 1,
        findingsCount: null,
      },
      verdictChanged: true,
      scoreDelta: null,
      modelSwapped: false,
      modelTrajectory: ["m-1", "m-1"],
      evidenceDelta: 0,
    } satisfies RetryDiffResult)

    useReviewStore.setState({
      items: [
        {
          ...makeItem("proto-pending", "待处理原型类型", false),
          type: "toString" as unknown as ReviewItem["type"],
        },
        {
          ...makeItem("proto-resolved", "已解决原型类型", true),
          type: "constructor" as unknown as ReviewItem["type"],
        },
      ],
    })

    const { container } = render(<FollowupCenterView projectPath="test-proj" ledger={createRunEventLedger()} />)

    expect(screen.getByTestId("followup-blocked-banner").textContent).toContain("稿件检查")
    expect(screen.getByTestId("followup-blocking-item-constructor").textContent).toContain("稿件检查未通过")
    expect(screen.getByTestId("followup-blocking-item-constructor").textContent).toContain("需先解决「稿件检查」")
    expect(screen.getByTestId("followup-retry-diff-constructor").textContent).toContain("toString → __proto__")
    expect(screen.getByTestId("followup-item-proto-pending").textContent).toContain("toString")
    expect(screen.getByTestId("followup-item-proto-resolved").textContent).toContain("constructor")
    expect(container.textContent).not.toContain("function ")
    expect(container.textContent).not.toContain("[native code]")
  })
})

describe("FollowupCenterView — 带前缀副作用动作与批量安全守卫 (C8)", () => {
  it("单条 save: 动作执行真实写文件、更新索引并刷新 fileTree", async () => {
    useWikiStore.setState({
      project: { id: "proj-1", name: "测试书稿", path: "C:/book" },
      novelMode: true,
    })
    vi.mocked(readFile).mockImplementation(async (path: string) => {
      if (path.endsWith("index.md")) return "# Wiki Index\n\n## Queries\n"
      if (path.endsWith("log.md")) return "# Wiki Log\n"
      return ""
    })
    const refreshedTree = [{ name: "wiki", path: "C:/book/wiki", is_dir: true }]
    vi.mocked(listDirectory).mockResolvedValue(refreshedTree)
    const encoded = btoa("# Saved Query\nQuery body line")
    useReviewStore.setState({
      items: [
        {
          ...makeItem("sv-1", "保存查询结果", false),
          options: [{ label: "保存", action: `save:${encoded}` }],
        },
      ],
    })

    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-sv-1"))

    await waitFor(() => expect(writeFileAtomic).toHaveBeenCalled())
    const queryWrite = vi.mocked(writeFileAtomic).mock.calls.find(([p]) => String(p).includes("/wiki/queries/"))
    expect(queryWrite).toBeTruthy()
    expect(String(queryWrite?.[1])).toContain("Saved Query")
    expect(listDirectory).toHaveBeenCalledWith("C:/book")
    await waitFor(() => expect(useWikiStore.getState().fileTree).toEqual(refreshedTree))
    expect(useReviewStore.getState().items.find((i) => i.id === "sv-1")?.resolved).toBe(true)
  })

  it("单条 delete: 动作经确认后删除文件、刷新 fileTree 并递增 dataVersion；取消确认则不删除", async () => {
    useWikiStore.setState({
      project: { id: "proj-1", name: "测试书稿", path: "C:/book" },
      novelMode: true,
    })
    const confirmSpy = vi.fn(() => true)
    setConfirmDialogHandler(confirmSpy)
    const refreshedTree = [{ name: "wiki", path: "C:/book/wiki", is_dir: true }]
    vi.mocked(listDirectory).mockResolvedValue(refreshedTree)
    const prevVersion = useWikiStore.getState().dataVersion

    useReviewStore.setState({
      items: [
        {
          ...makeItem("del-1", "删除重复条目", false),
          type: "duplicate",
          options: [{ label: "删除", action: "delete:C:/book/wiki/dup.md" }],
        },
      ],
    })

    const view = render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-del-1"))

    await waitFor(() => expect(deleteFile).toHaveBeenCalledWith("C:/book/wiki/dup.md"))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(listDirectory).toHaveBeenCalledWith("C:/book")
    expect(useWikiStore.getState().fileTree).toEqual(refreshedTree)
    expect(useWikiStore.getState().dataVersion).toBe(prevVersion + 1)
    expect(useReviewStore.getState().items.find((i) => i.id === "del-1")?.resolved).toBe(true)

    view.unmount()
    vi.mocked(deleteFile).mockClear()
    confirmSpy.mockReturnValue(false)
    const versionBeforeCancel = useWikiStore.getState().dataVersion
    useReviewStore.setState({
      items: [
        {
          ...makeItem("del-2", "取消删除条目", false),
          type: "duplicate",
          options: [{ label: "删除", action: "delete:C:/book/wiki/keep.md" }],
        },
      ],
    })

    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-del-2"))

    await waitFor(() => expect(useReviewStore.getState().items.find((i) => i.id === "del-2")?.resolved).toBe(true))
    expect(deleteFile).not.toHaveBeenCalled()
    expect(useWikiStore.getState().dataVersion).toBe(versionBeforeCancel)
  })

  it("一键完成跳过 delete:/save:/__create_page__: 副作用项与矛盾项，仅解决安全项和待审章节并显示 followup-batch-skipped-notice", () => {
    useWikiStore.setState({
      project: { id: "proj-1", name: "测试书稿", path: "C:/book" },
      novelMode: true,
    })
    useReviewStore.setState({
      items: [
        makeItem("safe-1", "安全建议", false),
        {
          ...makeItem("contra-1", "时间线矛盾", false),
          type: "contradiction",
          options: [{ label: "接受", action: "accept" }],
        },
        {
          ...makeItem("del-1", "重复页删除", false),
          type: "duplicate",
          options: [{ label: "删除", action: "delete:C:/book/wiki/dup.md" }],
        },
        {
          ...makeItem("sv-1", "查询写盘", false),
          options: [{ label: "保存", action: `save:${btoa("# Note")}` }],
        },
        {
          ...makeItem("cr-1", "缺失实体建页", false),
          type: "missing-page",
          options: [{ label: "建页", action: "__create_page__:entity:hero" }],
        },
      ],
      novelReviewEntries: [makeEntry("entry-1", 4, false)],
    })

    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-all"))

    const state = useReviewStore.getState()
    expect(state.items.find((i) => i.id === "safe-1")).toMatchObject({ resolved: true, resolvedAction: "accept" })
    expect(state.novelReviewEntries.find((e) => e.id === "entry-1")?.resolved).toBe(true)
    expect(state.items.find((i) => i.id === "contra-1")?.resolved).toBe(false)
    expect(state.items.find((i) => i.id === "del-1")?.resolved).toBe(false)
    expect(state.items.find((i) => i.id === "sv-1")?.resolved).toBe(false)
    expect(state.items.find((i) => i.id === "cr-1")?.resolved).toBe(false)
    expect(deleteFile).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()
    const notice = screen.getByTestId("followup-batch-skipped-notice")
    expect(notice).toBeTruthy()
    expect(notice.textContent).toContain("3")
  })

  it("STD-001 回归：一键完成跳过 create:/创建 类建页副作用条目并展示 followup-batch-skipped-notice", () => {
    useWikiStore.setState({
      project: { id: "proj-1", name: "测试书稿", path: "C:/book" },
      novelMode: true,
    })
    useReviewStore.setState({
      items: [
        makeItem("safe-2", "普通建议", false),
        {
          ...makeItem("cr-prefixed", "新建人物页", false),
          type: "missing-page",
          options: [{ label: "创建", action: "create:设定/新人物.md" }],
        },
        {
          ...makeItem("cr-cjk", "中文创建动作", false),
          type: "missing-page",
          options: [{ label: "创建人物卡", action: "创建人物卡" }],
        },
      ],
    })

    render(<FollowupCenterView projectPath="C:/book" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-all"))

    const state = useReviewStore.getState()
    expect(state.items.find((i) => i.id === "safe-2")).toMatchObject({ resolved: true, resolvedAction: "accept" })
    expect(state.items.find((i) => i.id === "cr-prefixed")?.resolved).toBe(false)
    expect(state.items.find((i) => i.id === "cr-cjk")?.resolved).toBe(false)
    expect(writeFileAtomic).not.toHaveBeenCalled()
    const notice = screen.getByTestId("followup-batch-skipped-notice")
    expect(notice).toBeTruthy()
    expect(notice.textContent).toContain("2")
  })

  it("STD-004 回归：projectPath 为空时不回退全局 wikiStore.project，不执行文件副作用", async () => {
    useWikiStore.setState({
      project: { id: "proj-global", name: "全局项目", path: "C:/global-proj" },
      novelMode: true,
    })
    const encoded = btoa("# Should Not Write\nBody")
    useReviewStore.setState({
      items: [
        {
          ...makeItem("sv-empty-proj", "无项目路径保存", false),
          options: [{ label: "保存", action: `save:${encoded}` }],
        },
      ],
    })

    render(<FollowupCenterView projectPath="" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-sv-empty-proj"))

    await waitFor(() => expect(useReviewStore.getState().items.find((i) => i.id === "sv-empty-proj")?.resolved).toBe(true))
    expect(writeFileAtomic).not.toHaveBeenCalled()
    expect(deleteFile).not.toHaveBeenCalled()
    expect(listDirectory).not.toHaveBeenCalled()
  })

  it("STD-004 回归：显式 projectPath 优先于全局 wikiStore.project，副作用严格落盘到传入项目", async () => {
    useWikiStore.setState({
      project: { id: "proj-wrong", name: "错误项目", path: "C:/wrong-proj" },
      novelMode: true,
    })
    vi.mocked(readFile).mockImplementation(async (path: string) => {
      if (path.endsWith("index.md")) return "# Wiki Index\n\n## Queries\n"
      if (path.endsWith("log.md")) return "# Wiki Log\n"
      return ""
    })
    const encoded = btoa("# Right Target\nContent")
    useReviewStore.setState({
      items: [
        {
          ...makeItem("sv-right-proj", "目标项目保存", false),
          options: [{ label: "保存", action: `save:${encoded}` }],
        },
      ],
    })

    render(<FollowupCenterView projectPath="C:/right-proj" ledger={createRunEventLedger()} />)
    fireEvent.click(screen.getByTestId("followup-resolve-sv-right-proj"))

    await waitFor(() => expect(writeFileAtomic).toHaveBeenCalled())
    const writtenPaths = vi.mocked(writeFileAtomic).mock.calls.map(([p]) => String(p))
    expect(writtenPaths.some((p) => p.startsWith("C:/right-proj/wiki/queries/"))).toBe(true)
    expect(writtenPaths.every((p) => !p.includes("wrong-proj"))).toBe(true)
    expect(listDirectory).toHaveBeenCalledWith("C:/right-proj")
    expect(listDirectory).not.toHaveBeenCalledWith("C:/wrong-proj")
  })
})
