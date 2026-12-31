// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import type { CharacterStateStore } from "../character/character-state"
import type { BookRules } from "../planning/book-rules"
import type { OutlineModel } from "../planning/outline-model"
import {
  auditMacroScaleInflation,
} from "./macro-scale-inflation-audit"

function makeOutline(): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-31T00:00:00Z",
    volumes: [
      {
        number: 1,
        title: "第一卷 凡尘起风",
        arc: "筑基",
        chapters: [
          {
            id: "v01c005",
            volume: 1,
            chapter: 5,
            title: "初得灵石",
            pov: "林渊",
            arc: "起",
            entities: ["林渊", "青霜剑"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "",
          },
          {
            id: "v01c025",
            volume: 1,
            chapter: 25,
            title: "宗门大比",
            pov: "林渊",
            arc: "承",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "",
          },
        ],
        productionKit: {
          continuityLedger: [
            {
              chapter: 10,
              balances: [
                { accountKey: "gold:protagonist", kind: "currency", opening: 100, delta: 20, closing: 120, unit: "枚" },
              ],
            },
          ],
        },
      },
      {
        number: 2,
        title: "第二卷 东海风云",
        arc: "结丹",
        chapters: [
          {
            id: "v02c065",
            volume: 2,
            chapter: 65,
            title: "海外拍卖",
            pov: "林渊",
            arc: "转",
            entities: ["林渊", "镇魂玉佩"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "",
          },
          {
            id: "v02c095",
            volume: 2,
            chapter: 95,
            title: "秘境终战",
            pov: "林渊",
            arc: "合",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "",
          },
        ],
      },
    ],
  }
}

describe("macro-scale-inflation-audit", () => {
  it("audits 30-chapter sliding currency inflation (>5x), zero-cost realm leaps, and >25ch dormant assets", () => {
    const resourceLedger: ResourceLedgerStore = {
      lastUpdated: "2026-12-31T00:00:00Z",
      entries: [
        {
          item: "下品灵石",
          unit: "枚",
          currentHolder: "林渊",
          acquiredChapter: 1,
          currentBalance: 12000,
          lastAuditedChapter: 92,
          chapterBalances: {
            "5": { chapterNumber: 5, balance: 100, holder: "林渊" },
            "20": { chapterNumber: 20, balance: 150, holder: "林渊" },
            "45": { chapterNumber: 45, balance: 800, holder: "林渊" },
            "75": { chapterNumber: 75, balance: 1500, holder: "林渊" },
          },
          transferHistory: [
            { fromChapter: 12, fromHolder: "", toHolder: "林渊", kind: "stock", stockBalance: 130 },
            { fromChapter: 55, fromHolder: "", toHolder: "林渊", kind: "gain", delta: 700 },
            { fromChapter: 80, fromHolder: "林渊", toHolder: "丹师", kind: "loss", delta: -200 },
          ],
        },
        {
          item: "青霜剑",
          currentHolder: "林渊",
          acquiredChapter: 5,
          lastAuditedChapter: 10,
          itemState: "carried",
          transferHistory: [{ fromChapter: 8, fromHolder: "", toHolder: "林渊" }],
        },
        {
          item: "镇魂玉佩",
          currentHolder: "林渊",
          acquiredChapter: 12,
          itemState: "carried",
          transferHistory: [],
        },
        {
          item: "一次性护身符",
          currentHolder: "林渊",
          acquiredChapter: 3,
          itemState: "consumed",
          transferHistory: [],
        },
      ],
    }

    const characterStates: CharacterStateStore = {
      lastUpdated: "2026-12-31T00:00:00Z",
      characters: [
        {
          characterName: "林渊",
          currentLocation: "东海",
          status: "正常",
          equipment: ["九霄雷印", "流云甲"],
          abilities: ["缩地成寸", "太虚剑意"],
          relationships: {},
          lastUpdatedChapter: 95,
          lastSeenChapter: 95,
          lastUpdatedAt: "",
          chapterSnapshots: {
            "10": {
              chapterNumber: 10,
              currentLocation: "青云宗",
              status: "正常",
              equipment: ["九霄雷印", "流云甲"],
              abilities: ["缩地成寸", "太虚剑意"],
            },
            "90": {
              chapterNumber: 90,
              currentLocation: "东海",
              status: "正常",
              equipment: ["流云甲"],
              abilities: ["太虚剑意"],
            },
          },
          cultivation: {
            system: "灵脉修仙",
            realm: "化神",
            milestones: [
              { chapter: 5, realm: "炼气" },
              // 无代价跨两阶跳升：炼气(1) -> 金丹(3)
              { chapter: 25, realm: "金丹", note: "偶得灵泉" },
              // 高频连破（2 章后）且无代价：金丹(3) -> 元婴(4)
              { chapter: 27, realm: "元婴", note: "顺势突破" },
              // 合法带代价突破（元婴 -> 化神，标注天劫重伤 + 80 章资源消耗）
              { chapter: 82, realm: "化神", note: "渡雷劫重伤濒死后破境" },
            ],
          },
        },
        {
          characterName: "已故反派",
          currentLocation: "古墓",
          status: "死亡",
          isAlive: false,
          deathChapter: 20,
          equipment: ["幽冥刃"],
          abilities: ["血影步"],
          relationships: {},
          lastUpdatedChapter: 20,
          lastUpdatedAt: "",
        },
      ],
    }

    const report = auditMacroScaleInflation({
      resourceLedger,
      characterStates,
      outlineModel: makeOutline(),
      currentChapter: 95,
    })

    expect(report.currentChapter).toBe(95)
    expect(report.currencyInflation.windowSize).toBe(30)
    expect(report.currencyInflation.alertMultiplierThreshold).toBe(5)
    expect(report.currencyInflation.baselineWindow).toEqual([1, 30])
    expect(report.currencyInflation.baselineMedian).toBe(125)
    // 第 2 窗 [31..60] 含 800, 830 -> 中位 815 -> 6.52x (>5x warning)
    // 第 3 窗 [61..90] 含 1500, 630 -> 中位 1065 -> 8.52x (>5x warning)
    expect(report.currencyInflation.alertWindowCount).toBeGreaterThanOrEqual(2)
    expect(report.currencyInflation.peakMultiplier).toBeGreaterThan(5)

    // 战力跳阶：炼气->金丹 (tier_skip_no_cost) + 金丹->元婴 (rapid_breakthrough_no_cost)，化神有代价不告警
    expect(report.realmLeapAudit.analyzedCharacters).toBe(1)
    expect(report.realmLeapAudit.zeroCostLeapCount).toBe(2)
    expect(report.realmLeapAudit.tierSkipCount).toBe(1)
    expect(report.realmLeapAudit.rapidBreakthroughCount).toBe(1)
    expect(report.realmLeapAudit.alert).toBe(true)

    // 沉睡资产：青霜剑(最后10章，沉睡85章)、九霄雷印(10章，沉睡85章)、缩地成寸(10章，沉睡85章)、
    // 镇魂玉佩(大纲第65章提及，沉睡30章 >25)；一次性护身符(已消耗)与已故反派资产排除；流云甲/太虚剑意90章活跃排除
    const dormantNames = report.dormantAssets.map((d) => d.assetName)
    expect(dormantNames).toEqual(expect.arrayContaining(["青霜剑", "九霄雷印", "缩地成寸", "镇魂玉佩"]))
    expect(dormantNames).not.toContain("一次性护身符")
    expect(dormantNames).not.toContain("幽冥刃")
    expect(dormantNames).not.toContain("流云甲")
    expect(dormantNames).not.toContain("太虚剑意")
    expect(report.dormantAssets.find((d) => d.assetName === "镇魂玉佩")?.lastActiveChapter).toBe(65)
    expect(report.dormantAssets.find((d) => d.assetName === "镇魂玉佩")?.dormantChapters).toBe(30)
    expect(report.dormantAssets.find((d) => d.assetName === "镇魂玉佩")?.volumeAtLastSeen).toBe(2)
    expect(report.alerts.length).toBe(3)
    expect(["high", "critical"]).toContain(report.overallRiskLevel)
  })

  it("supports bookRules ladder extraction, explicit realmLadder, numeric/sequence ranks, and chapterSnapshots fallback", () => {
    const bookRules: BookRules = {
      version: "1.0",
      prohibitions: ["境界阶梯：学徒 → 见习 → 正式 → 导师 → 圣者"],
      allowedDeviations: [],
    }
    const characterStates: CharacterStateStore = {
      lastUpdated: "",
      characters: [
        {
          characterName: "艾伦",
          currentLocation: "学院",
          status: "正常",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 40,
          lastUpdatedAt: "",
          chapterSnapshots: {
            "5": {
              chapterNumber: 5,
              currentLocation: "学院",
              status: "正常",
              equipment: [],
              abilities: [],
              cultivation: { realm: "学徒" },
            },
            "15": {
              chapterNumber: 15,
              currentLocation: "学院",
              status: "正常",
              equipment: [],
              abilities: [],
              cultivation: { realm: "正式" },
            },
            "16": {
              chapterNumber: 16,
              currentLocation: "学院",
              status: "正常",
              equipment: [],
              abilities: [],
              cultivation: { realm: "圣者" },
            },
          },
        },
        {
          characterName: "侦探",
          currentLocation: "雾都",
          status: "正常",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 40,
          lastUpdatedAt: "",
          cultivation: {
            realm: "序列5",
            milestones: [
              { chapter: 2, realm: "序列9" },
              { chapter: 10, realm: "序列6" },
            ],
          },
        },
        {
          characterName: "武者",
          currentLocation: "江湖",
          status: "正常",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 40,
          lastUpdatedAt: "",
          cultivation: {
            realm: "五阶",
            milestones: [
              { chapter: 3, realm: "一阶" },
              { chapter: 20, realm: "五阶" },
            ],
          },
        },
      ],
    }

    const report = auditMacroScaleInflation({
      bookRules,
      characterStates,
    })

    expect(report.currentChapter).toBe(40)
    // 艾伦(2次跳阶) + 侦探(序列9->序列6跳3阶) + 武者(一阶->五阶跳4阶)
    expect(report.realmLeapAudit.tierSkipCount).toBe(4)
    expect(report.overallRiskLevel).toBe("critical")

    // 显式自定义 realmLadder + 自定义货币关键词 + 资源损失抵消跳阶代价
    const customReport = auditMacroScaleInflation(
      {
        realmLadder: ["初境", "中境", "高境", "极境"],
        resourceLedger: {
          lastUpdated: "",
          entries: [
            {
              item: "魔核",
              currentHolder: "卡特",
              acquiredChapter: 1,
              currentBalance: 10,
              lastAuditedChapter: 5,
              transferHistory: [],
            },
            {
              item: "魔核",
              currentHolder: "卡特",
              acquiredChapter: 40,
              currentBalance: 150,
              lastAuditedChapter: 40,
              transferHistory: [{ fromChapter: 12, fromHolder: "卡特", toHolder: "", kind: "loss", delta: -5 }],
            },
          ],
        },
        characterStates: {
          lastUpdated: "",
          characters: [
            {
              characterName: "卡特",
              currentLocation: "",
              status: "",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 40,
              lastUpdatedAt: "",
              cultivation: {
                realm: "高境",
                milestones: [
                  { chapter: 10, realm: "初境" },
                  { chapter: 13, realm: "高境" },
                ],
              },
            },
          ],
        },
      },
      { currencyKeywords: ["魔核"], windowSize: 30, windowStep: 15 },
    )
    // 因第 12 章有 loss 消耗，不算无代价跳阶
    expect(customReport.realmLeapAudit.zeroCostLeapCount).toBe(0)
    // 10 -> 150 为 15x (> 10x critical)
    expect(customReport.currencyInflation.windows.some((w) => w.severity === "critical")).toBe(true)
  })

  it("handles empty stores and dormant-only medium risk cleanly", () => {
    const empty = auditMacroScaleInflation({})
    expect(empty.currentChapter).toBe(1)
    expect(empty.currencyInflation.windows).toEqual([])
    expect(empty.realmLeapAudit.zeroCostLeapCount).toBe(0)
    expect(empty.dormantAssetCount).toBe(0)
    expect(empty.overallRiskLevel).toBe("low")
    expect(empty.alerts).toEqual([])

    const dormantOnly = auditMacroScaleInflation({
      currentChapter: 40,
      resourceLedger: {
        lastUpdated: "",
        entries: [
          {
            item: "玄铁令牌",
            currentHolder: "主角",
            acquiredChapter: 5,
            transferHistory: [],
          },
        ],
      },
    })
    expect(dormantOnly.dormantAssetCount).toBe(1)
    expect(dormantOnly.dormantAssets[0]?.dormantChapters).toBe(35)
    expect(dormantOnly.dormantAssets[0]?.severity).toBe("medium")
    expect(dormantOnly.overallRiskLevel).toBe("medium")
  })

  it("covers inferred currentChapter from ledger/outline, numeric Arabic tiers, unknown realms, and non-snapshot character assets", () => {
    const report = auditMacroScaleInflation({
      resourceLedger: {
        lastUpdated: "",
        entries: [
          {
            item: "金票",
            currentHolder: "主角",
            acquiredChapter: 2,
            chapterBalances: {
              "2": { chapterNumber: 2, balance: 50, holder: "主角" },
              "62": { chapterNumber: 62, balance: 350, holder: "主角" },
            },
            transferHistory: [{ fromChapter: 10, fromHolder: "", toHolder: "主角", delta: 10 }],
          },
          {
            item: "传家玉玺",
            currentHolder: "",
            acquiredChapter: 3,
            chapterBalances: { "4": { chapterNumber: 4, balance: 1, holder: "" } },
            transferHistory: [],
          },
        ],
      },
      characterStates: {
        lastUpdated: "",
        characters: [
          {
            characterName: "无快照配角",
            currentLocation: "京城",
            status: "正常",
            equipment: ["玄铁盾", " "],
            abilities: ["铁布衫"],
            relationships: {},
            lastUpdatedChapter: 8,
            lastUpdatedAt: "",
            cultivation: {
              realm: "9阶",
              milestones: [
                { chapter: 5, realm: "1阶" },
                { chapter: 7, realm: "未知奇异境" },
                { chapter: 8, realm: "2阶" },
              ],
            },
          },
        ],
      },
      outlineModel: {
        schemaVersion: 2,
        updatedAt: "",
        volumes: [
          {
            number: 1,
            title: "第一卷",
            arc: "",
            chapters: [
              {
                id: "v01c070",
                volume: 1,
                chapter: 70,
                title: "收官",
                pov: "主角",
                arc: "",
                entities: ["主角", " "],
                foreshadow: { plant: [], payoff: [] },
                constraints: [],
                prose: { goal: "", scenes: [], emotion: "" },
                updatedAt: "",
              },
            ],
            productionKit: {
              continuityLedger: [
                {
                  chapter: 65,
                  balances: [{ accountKey: "cult:mc", kind: "cultivation", opening: 1, delta: 1, closing: 2 }],
                },
              ],
            },
          },
        ],
      },
    })

    // currentChapter 自动推导为 70
    expect(report.currentChapter).toBe(70)
    // 1阶 -> 2阶 间隔 3 章无代价 -> rapid_breakthrough_no_cost (warning)
    expect(report.realmLeapAudit.rapidBreakthroughCount).toBe(1)
    // 传家玉玺 owner 为空 -> "未归属"，沉睡 66 章 -> high
    expect(report.dormantAssets.find((d) => d.assetName === "传家玉玺")?.owner).toBe("未归属")
    expect(report.dormantAssets.find((d) => d.assetName === "传家玉玺")?.severity).toBe("high")
    // 无快照配角的装备/能力按 lastUpdatedChapter=8 计沉睡 62 章
    expect(report.dormantAssets.map((d) => d.assetName)).toEqual(
      expect.arrayContaining(["玄铁盾", "铁布衫"]),
    )
    // 11.67x critical 通胀 + 3 项沉睡资产 -> critical
    expect(report.overallRiskLevel).toBe("critical")

    // 仅单项高频连破告警（无 critical 组合）+ 空格序列解析 + 同级同跨度按章排序 + 跨卷滑窗
    const highOnly = auditMacroScaleInflation({
      currentChapter: 20,
      outlineModel: {
        schemaVersion: 2,
        updatedAt: "",
        volumes: [
          {
            number: 2,
            title: "二卷",
            arc: "",
            chapters: [
              {
                id: "v02c015",
                volume: 2,
                chapter: 15,
                title: "二卷章",
                pov: "",
                arc: "",
                entities: [],
                foreshadow: { plant: [], payoff: [] },
                constraints: [],
                prose: { goal: "", scenes: [], emotion: "" },
                updatedAt: "",
              },
            ],
          },
          {
            number: 1,
            title: "一卷",
            arc: "",
            chapters: [
              {
                id: "v01c005",
                volume: 1,
                chapter: 5,
                title: "一卷章",
                pov: "",
                arc: "",
                entities: [],
                foreshadow: { plant: [], payoff: [] },
                constraints: [],
                prose: { goal: "", scenes: [], emotion: "" },
                updatedAt: "",
              },
            ],
          },
        ],
      },
      resourceLedger: {
        lastUpdated: "",
        entries: [
          {
            item: "银两",
            currentHolder: "新秀",
            acquiredChapter: 5,
            currentBalance: 100,
            lastAuditedChapter: 5,
            transferHistory: [],
          },
        ],
      },
      characterStates: {
        lastUpdated: "",
        characters: [
          {
            characterName: "新秀",
            currentLocation: "",
            status: "",
            equipment: [],
            abilities: [],
            relationships: {},
            lastUpdatedChapter: 18,
            lastUpdatedAt: "",
            cultivation: {
              realm: "序列 6",
              milestones: [
                { chapter: 10, realm: "序列 8" },
                { chapter: 12, realm: "序列 7" },
                { chapter: 14, realm: "序列 6" },
              ],
            },
          },
        ],
      },
    })
    expect(highOnly.currencyInflation.windows[0]?.volumeNumbers).toEqual([1, 2])
    expect(highOnly.realmLeapAudit.rapidBreakthroughCount).toBe(2)
    expect(highOnly.overallRiskLevel).toBe("high")
  })
})
