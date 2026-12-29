// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSummariesStore } from "../chapter/chapter-summaries"
import type { ForeshadowingStore } from "./foreshadowing-tracker"

const memFs = new Map<string, string>()

const hoisted = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, contents: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
  loadForeshadowingTracker: vi.fn<(projectPath: string) => Promise<ForeshadowingStore>>(),
  loadChapterSummaries: vi.fn<(projectPath: string) => Promise<ChapterSummariesStore>>(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: hoisted.readFile,
  writeFileAtomic: hoisted.writeFileAtomic,
  createDirectory: hoisted.createDirectory,
}))

vi.mock("./foreshadowing-tracker", () => ({
  loadForeshadowingTracker: hoisted.loadForeshadowingTracker,
}))

vi.mock("../chapter/chapter-summaries", () => ({
  loadChapterSummaries: hoisted.loadChapterSummaries,
}))

import {
  CAUSAL_CHAIN_GRAPH_FILE,
  auditSetupPayoffSufficiency,
  linkCausalChain,
  loadCausalChainGraph,
} from "./causal-chain-graph"

const PROJECT = "E:/NovelProj"
const GRAPH_PATH = `${PROJECT}/${CAUSAL_CHAIN_GRAPH_FILE}`

describe("causal-chain-graph", () => {
  beforeEach(() => {
    memFs.clear()
    vi.clearAllMocks()
    hoisted.createDirectory.mockResolvedValue(undefined)
    hoisted.readFile.mockImplementation(async (path: string) => {
      const val = memFs.get(path)
      if (val === undefined) throw new Error(`ENOENT: no such file: ${path}`)
      return val
    })
    hoisted.writeFileAtomic.mockImplementation(async (path: string, contents: string) => {
      memFs.set(path, contents)
    })
    hoisted.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    hoisted.loadChapterSummaries.mockResolvedValue({ entries: [], lastUpdated: "" })
  })

  it("atomically upserts valid causal chain links and persists sorted store", async () => {
    const first = await linkCausalChain(PROJECT, {
      id: "link-secret-tunnel",
      setupChapter: 3,
      setupSummary: "杂役房墙角发现风声异响",
      catalystChapter: 8,
      catalystSummary: "追兵封锁正门逼入后院",
      payoffChapter: 12,
      payoffSummary: "推开暗格密道绝境脱身",
      entities: ["林渊", "暗格密道"],
      status: "planted",
    })

    expect(first.created).toBe(true)
    expect(first.totalLinks).toBe(1)
    expect(hoisted.createDirectory).toHaveBeenCalledWith(`${PROJECT}/.novel`)
    expect(hoisted.writeFileAtomic).toHaveBeenCalledTimes(1)

    const updated = await linkCausalChain(PROJECT, {
      id: "link-secret-tunnel",
      setupChapter: 3,
      setupSummary: "杂役房墙角发现风声异响",
      catalystChapter: 8,
      catalystSummary: "追兵封锁正门逼入后院",
      payoffChapter: 12,
      payoffSummary: "推开暗格密道绝境脱身",
      entities: ["林渊", "暗格密道"],
      status: "paid_off",
    })

    expect(updated.created).toBe(false)
    expect(updated.totalLinks).toBe(1)
    const loaded = await loadCausalChainGraph(PROJECT)
    expect(loaded.links[0].status).toBe("paid_off")
  })

  it("rejects reverse causality, out-of-order catalyst, self-loops, and multi-hop DAG cycles fail-closed", async () => {
    await expect(
      linkCausalChain(PROJECT, {
        setupChapter: 15,
        setupSummary: "事后补写线索",
        payoffChapter: 10,
        payoffSummary: "提前反转",
      }),
    ).rejects.toThrow(/逆向因果/)

    await expect(
      linkCausalChain(PROJECT, {
        setupChapter: 3,
        setupSummary: "埋设引信",
        catalystChapter: 14,
        payoffChapter: 10,
        payoffSummary: "引爆高潮",
      }),
    ).rejects.toThrow(/逆向因果/)

    await expect(
      linkCausalChain(PROJECT, {
        setupChapter: 5,
        setupSummary: "同义自环事件",
        payoffChapter: 5,
        payoffSummary: "同义自环事件",
      }),
    ).rejects.toThrow(/自环/)

    await linkCausalChain(PROJECT, {
      id: "edge-a",
      setupNodeId: "node-secret-letter",
      setupChapter: 2,
      setupSummary: "取得密信",
      payoffNodeId: "node-expose-traitor",
      payoffChapter: 6,
      payoffSummary: "揭露叛徒",
    })

    // Issue #151 P2：按稳定节点 ID 检测环路，即使改写摘要措辞也无法绕过环路拦截
    await expect(
      linkCausalChain(PROJECT, {
        id: "edge-cycle",
        setupNodeId: "node-expose-traitor",
        setupChapter: 6,
        setupSummary: "揭露叛徒（改了一字文案）",
        payoffNodeId: "node-secret-letter",
        payoffChapter: 9,
        payoffSummary: "拿到密信（不同表述）",
      }),
    ).rejects.toThrow(/环路/)

    // 显式节点自环校验
    await expect(
      linkCausalChain(PROJECT, {
        id: "edge-self-node",
        setupNodeId: "node-same",
        setupChapter: 3,
        setupSummary: "事件甲",
        payoffNodeId: "node-same",
        payoffChapter: 8,
        payoffSummary: "事件乙",
      }),
    ).rejects.toThrow(/自环/)

    // 通用文案跨不同无共享节点 ID 的独立边不会误报成环
    const generic1 = await linkCausalChain(PROJECT, {
      id: "edge-generic-1",
      setupChapter: 3,
      setupSummary: "发现线索",
      payoffChapter: 5,
      payoffSummary: "冲突升级",
    })
    const generic2 = await linkCausalChain(PROJECT, {
      id: "edge-generic-2",
      setupChapter: 10,
      setupSummary: "冲突升级",
      payoffChapter: 12,
      payoffSummary: "发现线索",
    })
    expect(generic1.created).toBe(true)
    expect(generic2.created).toBe(true)
  })

  it("fails closed on corrupt JSON instead of silently overwriting .novel/causal-graph.json", async () => {
    memFs.set(GRAPH_PATH, "{ broken json")

    await expect(loadCausalChainGraph(PROJECT)).rejects.toThrow(/JSON 损坏/)
    await expect(
      linkCausalChain(PROJECT, {
        setupChapter: 1,
        setupSummary: "开篇埋线",
        payoffChapter: 5,
        payoffSummary: "中段兑现",
      }),
    ).rejects.toThrow(/JSON 损坏/)
    expect(hoisted.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("flags deus_ex_machina_risk on unanchored climax chapters and generates pre-planting suggestions", async () => {
    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: [
        {
          chapter: 10,
          happened: "第10章大决战反转，主角临时掏出「玄铁令」完成绝杀翻盘",
          stateChanges: [{ kind: "item", entity: "玄铁令", change: "主角亮出玄铁令" }],
          keyReveals: ["玄铁令可号令城卫军"],
          endingHook: "长老面色剧变",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const report = await auditSetupPayoffSufficiency(PROJECT, {
      climaxChapters: [10],
      minSetupLeadChapters: 3,
    })

    expect(report.unanchoredPayoffs).toHaveLength(1)
    expect(report.unanchoredPayoffs[0].riskType).toBe("deus_ex_machina_risk")
    expect(report.unanchoredPayoffs[0].reason).toBe("missing_prior_setup")
    expect(report.deusExMachinaRiskScore).toBeGreaterThanOrEqual(60)
    expect(report.riskLevel).toBe("high")
    expect(report.sufficiencyScore).toBeLessThanOrEqual(40)
    expect(report.prePlantingSuggestions).toHaveLength(1)
    expect(report.prePlantingSuggestions[0].recommendedWindow[1]).toBe(7)
    expect(report.prePlantingSuggestions[0].suggestedEntities).toContain("玄铁令")
  })

  it("passes sufficiency audit when climax chapter is anchored by prior causal link and foreshadowing", async () => {
    await linkCausalChain(PROJECT, {
      id: "link-token",
      setupChapter: 4,
      setupSummary: "老兵临终托付残缺玄铁令",
      catalystChapter: 8,
      catalystSummary: "城卫校尉认出玄铁令纹样",
      payoffChapter: 12,
      payoffSummary: "玄铁令调兵破局反杀",
      foreshadowingId: "fs-token",
      entities: ["玄铁令", "林渊"],
      status: "paid_off",
    })

    hoisted.loadForeshadowingTracker.mockResolvedValue({
      items: [
        {
          id: "fs-token",
          name: "残缺玄铁令",
          description: "可调动城卫军的信物",
          status: "resolved",
          plantedChapter: 4,
          advancedChapters: [8],
          resolvedChapter: 12,
          relatedCharacters: ["林渊"],
          relatedEvents: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: [
        {
          chapter: 12,
          happened: "第12章大高潮反转，林渊亮出「玄铁令」调兵破局",
          stateChanges: [{ kind: "item", entity: "玄铁令", change: "兑现兵权" }],
          keyReveals: [],
          endingHook: "暗幕黑手现身",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const report = await auditSetupPayoffSufficiency(PROJECT, {
      climaxChapters: [12],
      minSetupLeadChapters: 3,
    })

    expect(report.unanchoredPayoffs).toHaveLength(0)
    expect(report.deusExMachinaRiskScore).toBe(0)
    expect(report.sufficiencyScore).toBe(100)
    expect(report.riskLevel).toBe("low")
  })
})
