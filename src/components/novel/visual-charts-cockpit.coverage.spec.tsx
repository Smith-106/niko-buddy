// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 可视化驾驶舱与降级/懒加载图表容器全覆盖单测：
 * - diagnostics-visual-cockpit.tsx
 * - style-engine-radar-card.tsx
 * - status-dashboard-charts.tsx
 * - book-analysis-visual-charts.tsx
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { HealthItem, HealthReport } from "@/lib/diagnostics/health-check"
import type { BookStyleProfile, DismantlingChapter, ExtractedCharacter } from "@/lib/novel/character"
import type { Foreshadowing } from "@/lib/novel/memory"
import type { RunEvent, RunEventLedger } from "@/lib/novel/pipeline"
import type { FileNode } from "@/types/wiki"

const {
  isTauriMock,
  canRenderCanvasChartsMock,
  loadRunEventLedgerStoreMock,
  listDirectoryMock,
  readFileMock,
} = vi.hoisted(() => ({
  isTauriMock: vi.fn<() => boolean>(() => false),
  canRenderCanvasChartsMock: vi.fn<() => boolean>(() => false),
  loadRunEventLedgerStoreMock: vi.fn<(...args: unknown[]) => Promise<RunEventLedger | null>>(),
  listDirectoryMock: vi.fn<(dir: string) => Promise<FileNode[]>>(),
  readFileMock: vi.fn<(filePath: string) => Promise<string>>(),
}))

vi.mock("echarts/core", () => ({
  use: () => {},
  init: () => ({
    setOption: () => {},
    resize: () => {},
    dispose: () => {},
    on: () => {},
    off: () => {},
  }),
}))

vi.mock("echarts/charts", () => ({
  BarChart: {},
  FunnelChart: {},
  RadarChart: {},
  LineChart: {},
}))

vi.mock("echarts/components", () => ({
  DataZoomComponent: {},
  GridComponent: {},
  LegendComponent: {},
  MarkLineComponent: {},
  RadarComponent: {},
  TooltipComponent: {},
}))

vi.mock("echarts/renderers", () => ({
  CanvasRenderer: {},
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => isTauriMock(),
  }
})

vi.mock("@/lib/visual-theme-palette", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/visual-theme-palette")>()
  return {
    ...actual,
    canRenderCanvasCharts: () => canRenderCanvasChartsMock(),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    loadRunEventLedgerStore: (...args: unknown[]) => loadRunEventLedgerStoreMock(...args),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (dir: string) => listDirectoryMock(dir),
    readFile: (filePath: string) => readFileMock(filePath),
  }
})

import type { TFunction } from "i18next"
import {
  deriveDiagnosticsVisualData,
  DiagnosticsVisualCockpit,
} from "./diagnostics-visual-cockpit"
import {
  extractStyleTraitBadges,
  pickLatestChapterFile,
  StyleEngineRadarCard,
} from "./style-engine-radar-card"
import {
  deriveStatusDashboardVisualSeries,
  filterDashboardForeshadowingChainView,
  getSharedDashboardForeshadowingChainModel,
  StatusDashboardVisualCharts,
} from "./status-dashboard-charts"
import {
  BookAnalysisVisualOverview,
  deriveBookAnalysisVisualSeries,
} from "./book-analysis-visual-charts"
import type { ForeshadowingChainModel } from "./foreshadowing-visual-model"

function makeHealthItem(id: string, status: HealthItem["status"]): HealthItem {
  return {
    id,
    status,
    objectName: `对象-${id}`,
    evidenceSource: "test",
    checkedAt: "2026-12-11T00:00:00Z",
    userImpact: "无",
    suggestedAction: "保持",
    autoRecoverable: false,
    recoveries: [],
  }
}

function makeReport(statuses: HealthItem["status"][], projectPath = "/proj/demo"): HealthReport {
  return {
    checkedAt: "2026-12-11T00:00:00Z",
    projectPath,
    overall: statuses[0] ?? "healthy",
    items: statuses.map((status, idx) => makeHealthItem(`item-${idx}`, status)),
  }
}

function makeEvent(overrides: Partial<RunEvent> & Pick<RunEvent, "seq" | "kind" | "actor">): RunEvent {
  return {
    eventId: `${overrides.kind}:${overrides.seq}:test`,
    ts: "2026-12-11T00:00:00Z",
    evidenceRefs: [],
    ...overrides,
  }
}

function makeLedger(events: RunEvent[]): RunEventLedger {
  return {
    schemaVersion: "run-event-ledger/1.0",
    events,
  }
}

const fullStyleProfile: BookStyleProfile = {
  schemaVersion: 1,
  generatedAt: 1,
  sampledChapterIds: ["ch1"],
  narrativeDensity: "紧促克制",
  descriptionWeight: "白描少饰",
  emotionRendering: "借景藏情",
  sentenceStyle: "长短错落",
  rhetoricDensity: "低比喻",
  transitionStyle: "动作跳切",
  narrativeVoice: "第三人称限知",
  dialogueStyle: "留白机锋",
  thematicHabits: "宿命与抉择",
  constitution: "动作推进优先",
  samples: ["窗外雨声骤紧。"],
}

const sampleProse = [
  "“今夜动身？”沈听寒扣紧腰间短刀，廊下灯影晃动。",
  "苏晚晴没有回头，只把密信折进袖口，冷声道：“再迟一刻，城门便封了。”",
  "马蹄声碾过青石板，夜雨砸在瓦檐上，碎成一片冷白。",
].join("\n\n")

describe("DiagnosticsVisualCockpit & deriveDiagnosticsVisualData", () => {
  beforeEach(() => {
    isTauriMock.mockReturnValue(false)
    canRenderCanvasChartsMock.mockReturnValue(false)
    loadRunEventLedgerStoreMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it("derives all health statuses, event kinds, actor labels, gate outcomes, and attribution tie-breakers", () => {
    const report = makeReport(["healthy", "degraded", "attention_required", "unavailable", "unknown"])
    const events: RunEvent[] = [
      makeEvent({ seq: 0, kind: "retrieval", actor: "system", modelId: "m-alpha", budgetCost: { tokens: 100, calls: 1, wallclockMs: 500 } }),
      makeEvent({ seq: 1, kind: "generate", actor: "writer", modelId: "m-alpha", budgetCost: { tokens: 100, calls: 2, wallclockMs: 400 } }),
      makeEvent({ seq: 2, kind: "gate-run", actor: "critic", modelId: "m-beta", payload: { gate: "consistency", status: "pass" }, budgetCost: { tokens: 100, calls: 1, wallclockMs: 900 } }),
      makeEvent({ seq: 3, kind: "gate-run", actor: "reviser", modelId: "  ", payload: { gate: "anti_ai", status: "fail" }, budgetCost: { tokens: 100, calls: 1, wallclockMs: 500 } }),
      makeEvent({ seq: 4, kind: "gate-run", actor: "arbiter", payload: { gate: "quality", status: "skipped" }, budgetCost: { tokens: 0, calls: 0, wallclockMs: 0 } }),
      makeEvent({ seq: 5, kind: "retry", actor: "judge", budgetCost: { tokens: 50, calls: 1, wallclockMs: 100 } }),
      makeEvent({ seq: 6, kind: "accept", actor: "user", budgetCost: { tokens: 50, calls: 1, wallclockMs: 100 } }),
      makeEvent({ seq: 7, kind: "kb-rebuild", actor: "system", budgetCost: { tokens: 20, calls: 1, wallclockMs: 80 } }),
      makeEvent({ seq: 8, kind: "quota", actor: "system", budgetCost: { tokens: 10, calls: 1, wallclockMs: 40 } }),
      makeEvent({ seq: 9, kind: "stage", actor: "writer", budgetCost: { tokens: 5, calls: 1, wallclockMs: 20 } }),
      makeEvent({ seq: 10, kind: "error", actor: "critic", budgetCost: { tokens: 5, calls: 1, wallclockMs: 20 } }),
      makeEvent({ seq: 11, kind: "stage", actor: "system" }), // 无 budgetCost 跳过
      makeEvent({
        seq: 12,
        kind: "custom-unknown-kind" as unknown as RunEvent["kind"],
        actor: "custom-unknown-actor" as unknown as RunEvent["actor"],
        budgetCost: { tokens: 1, calls: 1, wallclockMs: 10 },
      }),
    ]

    const mockT = ((key: string) => `t:${key}`) as unknown as TFunction
    const withT = deriveDiagnosticsVisualData(report, makeLedger(events), mockT)
    expect(withT.health).toEqual({
      total: 5,
      healthy: 1,
      degraded: 1,
      attention: 1,
      unavailable: 1,
      unknown: 1,
      healthyRatio: 20,
    })
    expect(withT.gateRunCount).toBe(3)
    expect(withT.gatePassCount).toBe(1)
    expect(withT.gateFailCount).toBe(1)
    expect(withT.retryCount).toBe(1)
    expect(withT.hasBudgetData).toBe(true)
    expect(withT.byKind.some((r) => r.label === "t:visualStudio.diagnostics.kindGenerate")).toBe(true)
    expect(withT.byKind.some((r) => r.label === "custom-unknown-kind")).toBe(true)
    expect(withT.byActor.some((r) => r.label === "t:visualStudio.diagnostics.actorWriter")).toBe(true)
    expect(withT.byActor.some((r) => r.label === "custom-unknown-actor")).toBe(true)
    expect(withT.byModel.some((r) => r.label === "t:visualStudio.diagnostics.unsetModel")).toBe(true)

    // 不传 t + 空 report + null ledger
    const emptyRes = deriveDiagnosticsVisualData(makeReport([]), null)
    expect(emptyRes.health.healthyRatio).toBe(0)
    expect(emptyRes.hasLedgerEvents).toBe(false)
    expect(emptyRes.funnelStages.every((s) => s.sharePct === 0)).toBe(true)

    // calls-only 与 wallclockMs-only 归因份额分支
    const callsOnly = deriveDiagnosticsVisualData(
      report,
      makeLedger([
        makeEvent({ seq: 0, kind: "generate", actor: "writer", budgetCost: { calls: 3 } }),
        makeEvent({ seq: 1, kind: "retry", actor: "writer", budgetCost: { calls: 1 } }),
      ]),
    )
    expect(callsOnly.byKind[0]?.sharePct).toBe(75)

    const durationOnly = deriveDiagnosticsVisualData(
      report,
      makeLedger([
        makeEvent({ seq: 0, kind: "generate", actor: "writer", budgetCost: { wallclockMs: 3000 } }),
        makeEvent({ seq: 1, kind: "retry", actor: "writer", budgetCost: { wallclockMs: 1000 } }),
      ]),
    )
    expect(durationOnly.byKind[0]?.sharePct).toBe(75)
  })

  it("renders radial ring tones (0%, <50%, 50-79%, >=80%), switches attribution tabs, and covers fallback metric modes", () => {
    const ledgerTokens = makeLedger([
      makeEvent({ seq: 0, kind: "generate", actor: "writer", modelId: "claude-4", budgetCost: { tokens: 1200, calls: 2, wallclockMs: 3200 } }),
      makeEvent({ seq: 1, kind: "gate-run", actor: "critic", payload: { gate: "consistency", status: "pass" }, budgetCost: { tokens: 400, calls: 1, wallclockMs: 1100 } }),
    ])

    // 100% healthy -> text-success + tokens 模式
    const { rerender } = render(
      <DiagnosticsVisualCockpit report={makeReport(["healthy", "healthy"])} ledger={ledgerTokens} />,
    )
    expect(screen.getByTestId("diagnostics-visual-cockpit")).toBeTruthy()
    expect(screen.getByTestId("diagnostics-budget-fallback")).toBeTruthy()

    // 切换维度标签 actor / model / kind
    fireEvent.click(screen.getByTestId("diagnostics-attribution-tab-actor"))
    expect(screen.getByTestId("diagnostics-attribution-tab-actor").getAttribute("aria-selected")).toBe("true")
    fireEvent.click(screen.getByTestId("diagnostics-attribution-tab-model"))
    expect(screen.getByTestId("diagnostics-attribution-tab-model").getAttribute("aria-selected")).toBe("true")
    fireEvent.click(screen.getByTestId("diagnostics-attribution-tab-kind"))

    // 50% healthy -> text-warning + calls 模式
    rerender(
      <DiagnosticsVisualCockpit
        report={makeReport(["healthy", "degraded"])}
        ledger={makeLedger([
          makeEvent({ seq: 0, kind: "generate", actor: "writer", budgetCost: { calls: 4 } }),
        ])}
      />,
    )
    expect(screen.getByTestId("diagnostics-budget-fallback")).toBeTruthy()

    // 25% healthy -> text-destructive + wallclockMs 模式
    rerender(
      <DiagnosticsVisualCockpit
        report={makeReport(["healthy", "unavailable", "unavailable", "unavailable"])}
        ledger={makeLedger([
          makeEvent({ seq: 0, kind: "stage", actor: "system", budgetCost: { wallclockMs: 2500 } }),
        ])}
      />,
    )
    // 仅有 stage 事件：漏斗为空，归因有数据
    expect(screen.getByTestId("diagnostics-budget-fallback")).toBeTruthy()

    // 0 checks + 仅无 budgetCost 的事件（漏斗有数据、归因为空）
    rerender(
      <DiagnosticsVisualCockpit
        report={makeReport([])}
        ledger={makeLedger([makeEvent({ seq: 0, kind: "retrieval", actor: "system" })])}
      />,
    )
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3)

    // 空账本展示 empty 占位
    rerender(<DiagnosticsVisualCockpit report={makeReport(["healthy"])} ledger={null} />)
    expect(screen.getByTestId("diagnostics-budget-empty")).toBeTruthy()
  })

  it("loads ledger via Tauri store, handles project switch, errors, unmount cancellation, and lazy ECharts path", async () => {
    isTauriMock.mockReturnValue(true)
    canRenderCanvasChartsMock.mockReturnValue(true)

    const loaded = makeLedger([
      makeEvent({ seq: 0, kind: "generate", actor: "writer", budgetCost: { tokens: 2000, calls: 2, wallclockMs: 1800 } }),
    ])
    loadRunEventLedgerStoreMock.mockResolvedValueOnce(loaded)

    const { rerender, unmount } = render(
      <DiagnosticsVisualCockpit report={makeReport(["healthy"], "/proj/a")} />,
    )

    await waitFor(
      () => {
        expect(screen.getByTestId("diagnostics-funnel-echarts")).toBeTruthy()
        expect(screen.getByTestId("diagnostics-attribution-echarts")).toBeTruthy()
      },
      { timeout: 5000 },
    )

    // 切换项目路径且加载报错 -> 捕获异常并清零账本
    loadRunEventLedgerStoreMock.mockRejectedValueOnce(new Error("disk read failed"))
    rerender(<DiagnosticsVisualCockpit report={makeReport(["healthy"], "/proj/b")} />)
    await waitFor(() => {
      expect(screen.getByTestId("diagnostics-budget-empty")).toBeTruthy()
    })

    // 空项目路径不触发加载
    rerender(<DiagnosticsVisualCockpit report={makeReport(["healthy"], "")} />)
    expect(screen.getByTestId("diagnostics-budget-empty")).toBeTruthy()

    // 卸载前挂起的 promise 解析不触发状态更新（cancelled=true）
    let resolvePending: (val: RunEventLedger | null) => void = () => {}
    loadRunEventLedgerStoreMock.mockImplementationOnce(
      () => new Promise<RunEventLedger | null>((resolve) => { resolvePending = resolve }),
    )
    rerender(<DiagnosticsVisualCockpit report={makeReport(["healthy"], "/proj/c")} />)
    unmount()
    await act(async () => {
      resolvePending(loaded)
      await Promise.resolve()
    })
  })
})

describe("StyleEngineRadarCard & helpers", () => {
  beforeEach(() => {
    isTauriMock.mockReturnValue(false)
    listDirectoryMock.mockReset()
    readFileMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it("extracts trait badges and picks latest chapter across nested folders, prefixes, and tie-breakers", () => {
    expect(extractStyleTraitBadges(null)).toEqual([])
    expect(extractStyleTraitBadges(undefined)).toEqual([])

    const partial: BookStyleProfile = {
      ...fullStyleProfile,
      dialogueStyle: "   ",
      thematicHabits: "",
    }
    const defaultBadges = extractStyleTraitBadges(partial)
    expect(defaultBadges).toHaveLength(7)
    expect(defaultBadges[0]?.label).toBe("narrativeVoice")

    const customBadges = extractStyleTraitBadges(fullStyleProfile, (k) => `L:${k}`)
    expect(customBadges).toHaveLength(9)
    expect(customBadges[8]?.label).toBe("L:thematicHabits")

    expect(pickLatestChapterFile([])).toBeNull()
    const tree: FileNode[] = [
      { name: "index.md", path: "/c/index.md", is_dir: false },
      { name: "README.md", path: "/c/README.md", is_dir: false },
      { name: "notes.txt", path: "/c/notes.txt", is_dir: false },
      { name: "empty-dir", path: "/c/empty-dir", is_dir: true },
      {
        name: "vol1",
        path: "/c/vol1",
        is_dir: true,
        children: [
          { name: "第2章 旧巷.md", path: "/c/vol1/ch2.md", is_dir: false },
          { name: "chapter-10.md", path: "/c/vol1/chapter-10.md", is_dir: false },
          { name: "005-scene.md", path: "/c/vol1/005-scene.md", is_dir: false },
          { name: "prologue.md", path: "/c/vol1/prologue.md", is_dir: false },
          { name: "epilogue.md", path: "/c/vol1/epilogue.md", is_dir: false },
        ],
      },
    ]
    expect(pickLatestChapterFile(tree)?.name).toBe("chapter-10.md")

    // 无数字文件名命中 localeCompare 平局排序
    const noDigitTree: FileNode[] = [
      { name: "alpha.md", path: "/c/alpha.md", is_dir: false },
      { name: "zeta.md", path: "/c/zeta.md", is_dir: false },
    ]
    expect(pickLatestChapterFile(noDigitTree)?.name).toBe("zeta.md")
  })

  it("renders override text/label, hides matrix without targetStyle, and samples latest chapter in Tauri mode", async () => {
    const { rerender, unmount } = render(
      <StyleEngineRadarCard
        projectPath="/proj/novel"
        targetStyle={fullStyleProfile}
        sampleTextOverride={sampleProse}
        sampleLabelOverride="第 8 章"
      />,
    )
    expect(screen.getByTestId("style-engine-radar-section")).toBeTruthy()
    expect(screen.getByTestId("style-trait-matrix")).toBeTruthy()
    expect(listDirectoryMock).not.toHaveBeenCalled()

    // targetStyle 为 null 时隐藏矩阵；非 Tauri 跳过读盘
    rerender(<StyleEngineRadarCard projectPath="/proj/novel" targetStyle={null} />)
    expect(screen.queryByTestId("style-trait-matrix")).toBeNull()
    expect(listDirectoryMock).not.toHaveBeenCalled()

    // 开启 Tauri：正常读取带 frontmatter 章节
    isTauriMock.mockReturnValue(true)
    listDirectoryMock.mockResolvedValueOnce([
      { name: "第3章 惊蛰.md", path: "/proj/t1/wiki/chapters/ch3.md", is_dir: false },
    ])
    readFileMock.mockResolvedValueOnce(`---\ntitle: 惊蛰\n---\n${sampleProse}`)
    rerender(<StyleEngineRadarCard projectPath="/proj/t1" targetStyle={fullStyleProfile} />)
    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith("/proj/t1/wiki/chapters/ch3.md")
    })

    // 无数字章节名（fallbackName）
    listDirectoryMock.mockResolvedValueOnce([
      { name: "prologue.md", path: "/proj/t2/wiki/chapters/prologue.md", is_dir: false },
    ])
    readFileMock.mockResolvedValueOnce(sampleProse)
    rerender(<StyleEngineRadarCard projectPath="/proj/t2" targetStyle={null} />)
    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith("/proj/t2/wiki/chapters/prologue.md")
    })

    // 仅 frontmatter 无正文（body.length === 0 -> sample=null）
    listDirectoryMock.mockResolvedValueOnce([
      { name: "ch1.md", path: "/proj/t3/wiki/chapters/ch1.md", is_dir: false },
    ])
    readFileMock.mockResolvedValueOnce("---\ntitle: empty\n---\n   ")
    rerender(<StyleEngineRadarCard projectPath="/proj/t3" targetStyle={null} />)
    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith("/proj/t3/wiki/chapters/ch1.md")
    })

    // 空目录（latest === null）
    listDirectoryMock.mockResolvedValueOnce([])
    rerender(<StyleEngineRadarCard projectPath="/proj/t4" targetStyle={null} />)
    await waitFor(() => {
      expect(listDirectoryMock).toHaveBeenCalledWith("/proj/t4/wiki/chapters")
    })

    // 读盘抛错（non-fatal catch）
    listDirectoryMock.mockRejectedValueOnce(new Error("permission denied"))
    rerender(<StyleEngineRadarCard projectPath="/proj/t5" targetStyle={null} />)
    await waitFor(() => {
      expect(listDirectoryMock).toHaveBeenCalledWith("/proj/t5/wiki/chapters")
    })

    // 卸载取消（readFile 期间卸载）
    let resolveFile: (val: string) => void = () => {}
    listDirectoryMock.mockResolvedValueOnce([
      { name: "ch9.md", path: "/proj/t6/wiki/chapters/ch9.md", is_dir: false },
    ])
    readFileMock.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveFile = resolve }),
    )
    rerender(<StyleEngineRadarCard projectPath="/proj/t6" targetStyle={null} />)
    await waitFor(() => {
      expect(readFileMock).toHaveBeenCalledWith("/proj/t6/wiki/chapters/ch9.md")
    })
    unmount()
    await act(async () => {
      resolveFile(sampleProse)
      await Promise.resolve()
    })
  })
})

describe("StatusDashboardVisualCharts & cache/filter helpers", () => {
  beforeEach(() => {
    canRenderCanvasChartsMock.mockReturnValue(false)
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  const sampleForeshadowings: Foreshadowing[] = [
    {
      id: "f1",
      name: "古玉伏笔",
      description: "沈听寒佩玉",
      status: "planted",
      plantedChapter: 1,
      advancedChapters: [5],
      relatedCharacters: ["沈听寒"],
      relatedEvents: [],
      notes: "",
    },
    {
      id: "f2",
      name: "密信回收",
      description: "已揭示",
      status: "resolved",
      plantedChapter: 2,
      advancedChapters: [],
      resolvedChapter: 8,
      relatedCharacters: ["苏晚晴"],
      relatedEvents: [],
      notes: "",
    },
  ]

  it("covers shared chain cache hit, miss, sameStringList branches, eviction, and filter view paths", () => {
    const m1 = getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 12,
      stopWordsRaw: "的,了",
      knownEntities: ["沈听寒", "苏晚晴"],
    })
    // 等值不同引用数组命中缓存（sameStringList 逐元素相等分支）
    const m1Hit = getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 12,
      stopWordsRaw: "的,了",
      knownEntities: ["沈听寒", "苏晚晴"],
    })
    expect(m1Hit).toBe(m1)

    // 长度不同 / 同长元素不同 / 默认 knownEntities，累计超过 SHARED_CHAIN_CACHE_LIMIT(4) 触发 shift 淘汰
    getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 12,
      stopWordsRaw: "的,了",
      knownEntities: ["沈听寒"],
    })
    getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 12,
      stopWordsRaw: "的,了",
      knownEntities: ["沈听寒", "谢玄冥"],
    })
    getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 20,
      stopWordsRaw: "",
    })
    const m5 = getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 40,
      stopWordsRaw: "之",
    })
    expect(m5.rows.length).toBeGreaterThan(0)

    // filterDashboardForeshadowingChainView：fast path + statusFilter + non-all windowId + empty presets
    const allView = filterDashboardForeshadowingChainView(m1, "all", "all")
    expect(allView.rows).toBe(m1.rows)
    const openView = filterDashboardForeshadowingChainView(m1, "open", "all")
    expect(openView.rows.every((r) => r.item.status !== "resolved")).toBe(true)

    const longItems: Foreshadowing[] = [
      ...sampleForeshadowings,
      {
        id: "f3",
        name: "后段悬念",
        description: "",
        status: "planted",
        plantedChapter: 45,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]
    const longModel = getSharedDashboardForeshadowingChainModel({
      items: longItems,
      anchor: 60,
      stopWordsRaw: "",
    })
    const nonAllPreset = longModel.presets.find((p) => p.kind !== "all")
    expect(nonAllPreset).toBeDefined()
    const windowed = filterDashboardForeshadowingChainView(longModel, "all", nonAllPreset!.id)
    expect(windowed.viewEndChapter).toBe(nonAllPreset!.end)

    const emptyPresetModel: ForeshadowingChainModel = { ...m1, presets: [] }
    const fallbackBounds = filterDashboardForeshadowingChainView(emptyPresetModel, "all", "all")
    expect(fallbackBounds.viewStartChapter).toBe(m1.minChapter)
    expect(fallbackBounds.viewEndChapter).toBe(m1.maxChapter)
  })

  it("derives entity/relation bars and renders null, fallback, empty sub-views, studio callback, and lazy ECharts", async () => {
    const series = deriveStatusDashboardVisualSeries({
      fullCounts: {
        character: 8,
        location: 5,
        organization: 4,
        event: 3,
        chapter: 12,
        "canon-rule": 2,
        "timeline-point": 1,
      },
      edgeGroups: {
        APPEARS_IN: 20,
        KNOWS: 15,
        LOCATED_AT: 10,
        CUSTOM_REL_1: 8,
        CUSTOM_REL_2: 7,
        CUSTOM_REL_3: 6,
        CUSTOM_REL_4: 5,
        CUSTOM_REL_5: 4,
        CUSTOM_REL_6: 3,
        ZERO_REL: 0,
      },
    })
    expect(series.entityBars).toHaveLength(7)
    expect(series.relationBars).toHaveLength(8)
    expect(series.relationBars[0]?.tone).toBe("primary")
    expect(series.relationBars[1]?.tone).toBe("success")
    expect(series.relationBars[2]?.tone).toBe("warning")
    expect(series.relationBars[3]?.tone).toBe("muted")
    expect(series.relationBars[3]?.label).toBe("CUSTOM_REL_1")

    // 全空返回 null
    const emptyRender = render(
      <StatusDashboardVisualCharts fullCounts={{}} edgeGroups={{}} foreshadowingItems={[]} anchor={null} />,
    )
    expect(emptyRender.container.innerHTML).toBe("")
    emptyRender.unmount()

    // 实体有数据但关系与伏笔为空 -> 切换关系展示空态 + 伏笔空态
    const onOpenStudio = vi.fn()
    const { rerender } = render(
      <StatusDashboardVisualCharts
        fullCounts={{
          character: 4,
          location: 3,
          organization: 2,
          event: 1,
          chapter: 5,
          "canon-rule": 1,
          "timeline-point": 1,
        }}
        edgeGroups={{}}
        foreshadowingItems={[]}
        anchor={5}
        onOpenForeshadowingStudio={onOpenStudio}
      />,
    )
    expect(screen.getByTestId("status-dashboard-bars-fallback")).toBeTruthy()
    fireEvent.click(screen.getByTestId("status-chart-tab-relations"))
    expect(screen.queryByTestId("status-dashboard-bars-fallback")).toBeNull()
    fireEvent.click(screen.getByTestId("status-chart-tab-entities"))

    // 触发打开伏笔工坊按钮
    const studioBtn = screen.getByRole("button", { name: "工作台" })
    fireEvent.click(studioBtn)
    expect(onOpenStudio).toHaveBeenCalledTimes(1)

    // 开启 Canvas ECharts 路径：先不传 chainModel 走内部共享缓存派生，再传 chainModel 覆盖注入分支
    canRenderCanvasChartsMock.mockReturnValue(true)
    rerender(
      <StatusDashboardVisualCharts
        fullCounts={{ character: 6 }}
        edgeGroups={{ APPEARS_IN: 9 }}
        foreshadowingItems={sampleForeshadowings}
        anchor={12}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("status-dashboard-entity-echarts")).toBeTruthy()
    })
    const providedModel = getSharedDashboardForeshadowingChainModel({
      items: sampleForeshadowings,
      anchor: 12,
      stopWordsRaw: "",
    })
    rerender(
      <StatusDashboardVisualCharts
        fullCounts={{ character: 6 }}
        edgeGroups={{ APPEARS_IN: 9 }}
        foreshadowingItems={sampleForeshadowings}
        anchor={12}
        chainModel={providedModel}
      />,
    )
    fireEvent.click(screen.getByTestId("status-chart-tab-relations"))
    await waitFor(() => {
      expect(screen.getByTestId("status-dashboard-entity-echarts")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("status-swimlane-filter-open"))
    fireEvent.click(screen.getByTestId("status-swimlane-filter-resolved"))
    fireEvent.click(screen.getByTestId("status-swimlane-filter-all"))
  })
})

describe("BookAnalysisVisualOverview & deriveBookAnalysisVisualSeries", () => {
  beforeEach(() => {
    canRenderCanvasChartsMock.mockReturnValue(false)
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  const characters: ExtractedCharacter[] = [
    {
      id: "c1",
      name: "沈听寒",
      aliases: [],
      importance: 9,
      category: "protagonist",
      firstAppearance: 1,
      lastAppearance: 10,
      appearanceCount: 20,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c2",
      name: "谢玄冥",
      aliases: [],
      importance: 9,
      category: "antagonist",
      firstAppearance: 1,
      lastAppearance: 10,
      appearanceCount: 15,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c3",
      name: "阿宁",
      aliases: [],
      importance: 5,
      category: "supporting",
      firstAppearance: 2,
      lastAppearance: 8,
      appearanceCount: 6,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c4",
      name: "掌柜",
      aliases: [],
      importance: 5,
      category: "minor",
      firstAppearance: 3,
      lastAppearance: 4,
      appearanceCount: 6,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c5",
      name: "路人甲",
      aliases: [],
      importance: -2,
      category: "minor",
      firstAppearance: 4,
      lastAppearance: 4,
      appearanceCount: -1,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
  ]

  const chapters: DismantlingChapter[] = [
    { id: "ch2", chapterNumber: 2, title: "暗流", content: "夜色 沉沉 ".repeat(40), status: "running" },
    { id: "ch1", chapterNumber: 1, title: "起势", content: "长街灯火。".repeat(30), status: "done" },
  ]

  it("derives sorted characters with tie-breakers, clamps negatives, and handles defaults", () => {
    const empty = deriveBookAnalysisVisualSeries({})
    expect(empty.topCharacters).toEqual([])
    expect(empty.chapterRhythm).toEqual([])
    expect(empty.avgCharCount).toBe(0)

    const derived = deriveBookAnalysisVisualSeries({
      characters,
      chapters,
      maxCharacters: 5,
      maxChapters: 2,
    })
    expect(derived.topCharacters.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c4", "c5"])
    expect(derived.topCharacters[4]?.importance).toBe(0)
    expect(derived.topCharacters[4]?.appearanceCount).toBe(0)
    expect(derived.categoryCounts).toEqual({ protagonist: 1, antagonist: 1, supporting: 1, minor: 2 })
    expect(derived.chapterRhythm.map((c) => c.chapterNumber)).toEqual([1, 2])
    expect(derived.avgCharCount).toBeGreaterThan(0)
  })

  it("renders null when empty, fallback regular & compact modes, single-panel variants, and lazy ECharts canvases", async () => {
    const empty = render(<BookAnalysisVisualOverview />)
    expect(empty.container.innerHTML).toBe("")
    empty.unmount()

    const onSelectCharacter = vi.fn()
    // 双列非紧凑降级模式 + dismantlingProjectTitle + 点击选中角色
    const { rerender } = render(
      <BookAnalysisVisualOverview
        characters={characters}
        dismantlingChapters={chapters}
        dismantlingProjectTitle="剑来拆解"
        selectedCharacterId="c1"
        onSelectCharacter={onSelectCharacter}
      />,
    )
    expect(screen.getByTestId("book-analysis-visual-overview").className).toContain("lg:grid-cols-2")
    expect(screen.getByTestId("book-analysis-character-fallback")).toBeTruthy()
    expect(screen.getByTestId("book-analysis-rhythm-fallback")).toBeTruthy()
    expect(screen.getByText(/剑来拆解/)).toBeTruthy()
    fireEvent.click(screen.getByTestId("book-analysis-weight-bar-c2"))
    expect(onSelectCharacter).toHaveBeenCalledWith("c2")

    // 紧凑降级模式（div 而非 button）
    rerender(
      <BookAnalysisVisualOverview
        characters={characters}
        dismantlingChapters={chapters}
        selectedCharacterId="c1"
        compact
      />,
    )
    expect(screen.getByTestId("book-analysis-weight-bar-c1").tagName).toBe("DIV")

    // 仅角色（部分分类计数为 0，且无章节面板）
    rerender(<BookAnalysisVisualOverview characters={[characters[0]]} />)
    expect(screen.getByTestId("book-analysis-character-fallback")).toBeTruthy()
    expect(screen.queryByTestId("book-analysis-rhythm-fallback")).toBeNull()

    // 仅章节（无角色、无标题）
    rerender(<BookAnalysisVisualOverview dismantlingChapters={chapters} />)
    expect(screen.queryByTestId("book-analysis-character-fallback")).toBeNull()
    expect(screen.getByTestId("book-analysis-rhythm-fallback")).toBeTruthy()

    // 开启 Canvas ECharts 懒加载模式
    canRenderCanvasChartsMock.mockReturnValue(true)
    rerender(
      <BookAnalysisVisualOverview
        characters={characters}
        dismantlingChapters={chapters}
        selectedCharacterId="c1"
        onSelectCharacter={onSelectCharacter}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("book-analysis-character-echarts")).toBeTruthy()
      expect(screen.getByTestId("book-analysis-rhythm-echarts")).toBeTruthy()
    })
  })
})
