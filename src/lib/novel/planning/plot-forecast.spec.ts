import { describe, expect, it } from "vitest"
import {
  MAX_FUTURE_BRANCHES,
  MIN_FUTURE_BRANCHES,
  forecastBranches,
  forecastFutureBranches,
  forecastResultsToContextText,
  type ForecastBranch,
} from "./plot-forecast"
import {
  createEmptySubplotBoardStore,
  type Subplot,
  type SubplotBoardStore,
} from "./subplot-board"

function makeSubplot(overrides: Partial<Subplot> & { id: string }): Subplot {
  return {
    title: overrides.id,
    status: "active",
    startChapter: 1,
    relatedCharacters: [],
    summary: "",
    progress: [],
    notes: "",
    ...overrides,
  }
}

function makeStore(items: Subplot[]): SubplotBoardStore {
  return { items, lastUpdated: "2026-01-01T00:00:00.000Z" }
}

function branch(overrides: Partial<ForecastBranch>): ForecastBranch {
  return {
    id: overrides.id ?? "b1",
    subplotId: overrides.subplotId ?? "s1",
    direction: "推进主线冲突",
    projectedChapter: 10,
    ...overrides,
  }
}

describe("forecastBranches（吸收自 inkos forecast 多线推演模式）", () => {
  it("空输入返回空结果（确定性纯函数）", () => {
    expect(forecastBranches(createEmptySubplotBoardStore(), [])).toEqual([])
  })

  it("活跃支线正常推进 → advance 无风险", () => {
    const store = makeStore([makeSubplot({ id: "s1" })])
    const results = forecastBranches(store, [branch({ subplotId: "s1" })])
    expect(results).toHaveLength(1)
    expect(results[0].verdict).toBe("advance")
    expect(results[0].risks).toEqual([])
  })

  it("已回收支线被推进 → dormant_revive error → revise", () => {
    const store = makeStore([
      makeSubplot({ id: "s1", status: "resolved", resolvedChapter: 5 }),
    ])
    const results = forecastBranches(store, [branch({ subplotId: "s1", projectedChapter: 9 })])
    expect(results[0].verdict).toBe("revise")
    expect(results[0].risks.some((r) => r.code === "dormant_revive" && r.severity === "error")).toBe(true)
  })

  it("已废弃支线被推进 → abandoned_reference error", () => {
    const store = makeStore([makeSubplot({ id: "s1", abandoned: true })])
    const results = forecastBranches(store, [branch({ subplotId: "s1" })])
    expect(results[0].verdict).toBe("revise")
    expect(results[0].risks.some((r) => r.code === "abandoned_reference")).toBe(true)
  })

  it("暂停支线直接推进 → paused_advance warn（不阻断 verdict）", () => {
    const store = makeStore([makeSubplot({ id: "s1", status: "paused" })])
    const results = forecastBranches(store, [branch({ subplotId: "s1" })])
    expect(results[0].verdict).toBe("advance")
    expect(results[0].risks.some((r) => r.code === "paused_advance" && r.severity === "warn")).toBe(true)
  })

  it("超出目标回收章 → target_overshoot warn", () => {
    const store = makeStore([makeSubplot({ id: "s1", targetResolutionChapter: 8 })])
    const results = forecastBranches(store, [branch({ subplotId: "s1", projectedChapter: 12 })])
    expect(results[0].verdict).toBe("advance")
    expect(results[0].risks.some((r) => r.code === "target_overshoot")).toBe(true)
  })

  it("同章多线并发 → concurrent_collision warn 注入该章全部分支", () => {
    const store = makeStore([makeSubplot({ id: "s1" }), makeSubplot({ id: "s2" })])
    const results = forecastBranches(store, [
      branch({ id: "b1", subplotId: "s1", projectedChapter: 7 }),
      branch({ id: "b2", subplotId: "s2", projectedChapter: 7 }),
    ])
    for (const r of results) {
      expect(r.risks.some((rk) => rk.code === "concurrent_collision")).toBe(true)
    }
    expect(results.every((r) => r.verdict === "advance")).toBe(true)
  })

  it("幽灵引用（不存在支线）→ error revise", () => {
    const results = forecastBranches(createEmptySubplotBoardStore(), [
      branch({ subplotId: "ghost" }),
    ])
    expect(results[0].verdict).toBe("revise")
    expect(results[0].risks[0].severity).toBe("error")
  })

  it("确定性：相同输入两次调用输出全等（JSON 序列化比对）", () => {
    const store = makeStore([
      makeSubplot({ id: "s1", status: "paused", targetResolutionChapter: 6 }),
    ])
    const input = [branch({ subplotId: "s1", projectedChapter: 9 })]
    expect(JSON.stringify(forecastBranches(store, input))).toBe(
      JSON.stringify(forecastBranches(store, input)),
    )
  })

  it("不回写 store（只读推演纪律：A23/ANL-013 C4 无第二真源）", () => {
    const store = makeStore([makeSubplot({ id: "s1", status: "active" })])
    forecastBranches(store, [branch({ subplotId: "s1" })])
    expect(store.items[0].status).toBe("active")
    expect(store.items[0].progress).toEqual([])
  })
})

describe("forecastResultsToContextText", () => {
  it("空结果返回空串", () => {
    expect(forecastResultsToContextText([])).toBe("")
  })

  it("含风险分支渲染警告/错误标签", () => {
    const store = makeStore([makeSubplot({ id: "s1", status: "resolved", resolvedChapter: 3 })])
    const results = forecastBranches(store, [branch({ id: "b1", subplotId: "s1" })])
    const text = forecastResultsToContextText(results)
    expect(text).toContain("[需修订]")
    expect(text).toContain("b1")
    expect(text).toContain("复活已闭合线")
  })
})

describe("forecastResultsToContextText 无风险分支", () => {
  it("零风险结果渲染「无预检风险」单行（不进风险拼接路径）", () => {
    const text = forecastResultsToContextText([
      { branchId: "b1", subplotId: "s1", risks: [], verdict: "advance" },
    ])
    expect(text).toBe("- [可推进] b1（支线 s1）：无预检风险")
  })

  it("真实推演出的零风险分支同样走该分支且多行分隔", () => {
    const store = makeStore([makeSubplot({ id: "s1", status: "active" })])
    const results = forecastBranches(store, [
      branch({ id: "b1", subplotId: "s1", projectedChapter: 5 }),
      branch({ id: "b2", subplotId: "s1", projectedChapter: 6 }),
    ])
    expect(results.every((r) => r.risks.length === 0)).toBe(true)
    const lines = forecastResultsToContextText(results).split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe("- [可推进] b1（支线 s1）：无预检风险")
  })
})

describe("MOD-16 Future Branching 多线推演（2-5 分支 / 概率 / 冲突风险 / 正史过期）", () => {
  it("2-5 条分支归一化概率、计算冲突风险分并支持正史变更 staleByCanonChange 标脏", () => {
    const store = makeStore([
      makeSubplot({ id: "s1", title: "青铜钥匙案", startChapter: 1, relatedCharacters: ["林渊"] }),
      makeSubplot({ id: "s2", title: "旧巷追踪", startChapter: 2, relatedCharacters: ["沈鸢"] }),
    ])
    const report = forecastFutureBranches(
      store,
      [
        branch({ id: "b1", subplotId: "s1", projectedChapter: 5, probability: 0.7, canonEntities: ["林渊"] }),
        branch({ id: "b2", subplotId: "s2", projectedChapter: 5, probability: 0.3, canonEntities: ["沈鸢"] }),
      ],
      { canonChange: { changedEntities: ["林渊"] } },
    )

    expect(report.branches.length).toBeGreaterThanOrEqual(MIN_FUTURE_BRANCHES)
    expect(report.branches.length).toBeLessThanOrEqual(MAX_FUTURE_BRANCHES)
    expect(report.truncated).toBe(false)
    const probSum = report.branches.reduce((s, b) => s + b.probability, 0)
    expect(probSum).toBeCloseTo(1, 2)
    expect(report.branches[0]?.staleByCanonChange).toBe(true)
    expect(report.branches[1]?.staleByCanonChange).toBe(false)
    expect(report.staleCount).toBe(1)
    expect(report.branches[0]?.conflictRiskScore).toBeGreaterThan(0)

    const rendered = forecastResultsToContextText(report.branches)
    expect(rendered).toContain("正史变更已过期")
    expect(rendered).toContain("概率")
  })

  it("单分支自动补齐至 2 条对比分支，超 5 条分支确定性截断至 5 条", () => {
    const store = makeStore([makeSubplot({ id: "s1" })])
    const padded = forecastFutureBranches(store, [branch({ id: "single", subplotId: "s1", projectedChapter: 4 })])
    expect(padded.branches).toHaveLength(2)

    const many = Array.from({ length: 7 }, (_, i) =>
      branch({ id: `m-${i}`, subplotId: "s1", projectedChapter: 4 + i, probability: 0.1 * (i + 1) }),
    )
    const capped = forecastFutureBranches(store, many)
    expect(capped.branches).toHaveLength(MAX_FUTURE_BRANCHES)
    expect(capped.truncated).toBe(true)
  })
})
