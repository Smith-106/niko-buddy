// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => {}),
  readFile: vi.fn(async () => ""),
  writeFileAtomic: vi.fn(async () => {}),
}))

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { logger } from "@/lib/utils"
import {
  collectPriorInvariantHistory,
  createEmptyInvariantsConfig,
  evaluateDeclarativeInvariants,
  loadDeclarativeInvariants,
  normalizeDeclarativeInvariantsConfig,
  parseChineseOrArabicNumber,
  saveDeclarativeInvariants,
  upsertDeclarativeInvariants,
  type DeclarativeInvariantsConfig,
  type DeclarativeInvariantsPatch,
} from "./declarative-invariants"

const createDirectoryMock = vi.mocked(createDirectory)
const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)

describe("declarative-invariants (branch & edge coverage)", () => {
  beforeEach(() => {
    createDirectoryMock.mockReset().mockResolvedValue(undefined)
    readFileMock.mockReset().mockResolvedValue("")
    writeFileAtomicMock.mockReset().mockResolvedValue(undefined)
  })

  describe("normalizeDeclarativeInvariantsConfig 全字段校验与非法过滤", () => {
    it("非对象输入返回空配置，非字符串 updatedAt 回退为空串", () => {
      expect(normalizeDeclarativeInvariantsConfig(null)).toEqual(createEmptyInvariantsConfig())
      expect(normalizeDeclarativeInvariantsConfig([])).toEqual(createEmptyInvariantsConfig())
      expect(normalizeDeclarativeInvariantsConfig("invalid")).toEqual(createEmptyInvariantsConfig())
      expect(normalizeDeclarativeInvariantsConfig({ updatedAt: 12345 })).toEqual(createEmptyInvariantsConfig(""))
    })

    it("规范化并过滤 conservation/monotonic/cooldown/prohibition 及扩展商贸规则的全部合法与非法形态", () => {
      const normalized = normalizeDeclarativeInvariantsConfig({
        updatedAt: "2026-12-30T00:00:00.000Z",
        conservationRules: [
          null,
          { id: "bad-no-total", name: "无总量", terms: [{ key: "甲" }] },
          { id: "bad-empty-terms", name: "无有效项", expectedTotal: 100, terms: [null, { key: "  " }] },
          {
            id: " cons-full ",
            name: " 完整守恒 ",
            description: " 含描述 ",
            expectedTotal: 100,
            tolerance: 2,
            activeChapters: [12, 3],
            terms: [
              { key: "甲", aliases: ["甲部", "甲部", "", 99], unit: "人" },
              { key: "乙" },
            ],
          },
          {
            id: "cons-min",
            name: "最小守恒",
            expectedTotal: 50,
            tolerance: -5,
            activeChapters: [0, 5],
            terms: [{ key: "丙" }],
          },
        ],
        monotonicBoundRules: [
          null,
          { id: "bad-mono", name: "缺metricKey" },
          {
            id: "mono-full",
            name: "完整单调",
            metricKey: "道行",
            aliases: ["永久道行", "永久道行"],
            unit: "年",
            monotonic: "non_decreasing",
            min: 0,
            max: 1000,
            activeChapters: [1, 50],
          },
          {
            id: "mono-down",
            name: "单调不增",
            metricKey: "寿元",
            monotonic: "non_increasing",
          },
          {
            id: "mono-min",
            name: "最小边界",
            metricKey: "槽位",
            monotonic: "unknown_dir",
            activeChapters: [5],
          },
        ],
        cooldownRules: [
          null,
          { id: "cd-bad", name: "间隔非正", triggerName: "大招", minIntervalChapters: 0 },
          {
            id: "cd-full",
            name: "完整冷却",
            triggerName: "天雷",
            aliases: ["九霄天雷", "九霄天雷"],
            minIntervalChapters: 3.8,
            lastUsedChapter: 7.9,
          },
          {
            id: "cd-min",
            name: "最小冷却",
            triggerName: "地火",
            minIntervalChapters: 2,
            lastUsedChapter: -1,
          },
        ],
        chapterRangeProhibitions: [
          null,
          { id: "pr-bad", name: "缺区间", chapterRange: [1], forbiddenTerms: ["量子"] },
          {
            id: "pr-full",
            name: "完整禁词",
            chapterRange: [20, 1],
            forbiddenTerms: ["量子", "量子", ""],
            forbidLatinLetters: true,
            allowList: ["OK", "OK"],
            severity: "P1",
          },
          {
            id: "pr-min",
            name: "最小禁词",
            chapterRange: [1, 10],
            forbiddenTerms: ["系统"],
            severity: "P0",
          },
          {
            id: "pr-bad-sev",
            name: "非法严重度",
            chapterRange: [1, 10],
            forbiddenTerms: ["外挂"],
            severity: "P9",
          },
        ],
        loadoutSlotRules: [{ id: "ls-1", name: "装配", maxSlots: 2, trackedItems: ["剑", "盾"] }],
        poolIsolationRules: [
          { id: "pi-1", name: "双池", pools: [{ poolId: "a", name: "私账" }, { poolId: "b", name: "公库" }] },
        ],
        currencyFxTables: [
          {
            id: "fx-1",
            name: "汇率",
            baseCurrency: "文",
            currencies: [{ currency: "文", rateToBase: 1 }, { currency: "银", rateToBase: 1000 }],
          },
        ],
      })

      expect(normalized.conservationRules).toEqual([
        {
          id: "cons-full",
          name: "完整守恒",
          description: "含描述",
          expectedTotal: 100,
          tolerance: 2,
          activeChapters: [3, 12],
          terms: [
            { key: "甲", aliases: ["甲部"], unit: "人" },
            { key: "乙" },
          ],
        },
        {
          id: "cons-min",
          name: "最小守恒",
          expectedTotal: 50,
          terms: [{ key: "丙" }],
        },
      ])
      expect(normalized.monotonicBoundRules).toEqual([
        {
          id: "mono-full",
          name: "完整单调",
          metricKey: "道行",
          aliases: ["永久道行"],
          unit: "年",
          monotonic: "non_decreasing",
          min: 0,
          max: 1000,
          activeChapters: [1, 50],
        },
        {
          id: "mono-down",
          name: "单调不增",
          metricKey: "寿元",
          monotonic: "non_increasing",
        },
        {
          id: "mono-min",
          name: "最小边界",
          metricKey: "槽位",
        },
      ])
      expect(normalized.cooldownRules).toEqual([
        {
          id: "cd-full",
          name: "完整冷却",
          triggerName: "天雷",
          aliases: ["九霄天雷"],
          minIntervalChapters: 3,
          lastUsedChapter: 7,
        },
        {
          id: "cd-min",
          name: "最小冷却",
          triggerName: "地火",
          minIntervalChapters: 2,
        },
      ])
      expect(normalized.chapterRangeProhibitions).toEqual([
        {
          id: "pr-full",
          name: "完整禁词",
          chapterRange: [1, 20],
          forbiddenTerms: ["量子"],
          forbidLatinLetters: true,
          allowList: ["OK"],
          severity: "P1",
        },
        {
          id: "pr-min",
          name: "最小禁词",
          chapterRange: [1, 10],
          forbiddenTerms: ["系统"],
          severity: "P0",
        },
        {
          id: "pr-bad-sev",
          name: "非法严重度",
          chapterRange: [1, 10],
          forbiddenTerms: ["外挂"],
        },
      ])
      expect(normalized.loadoutSlotRules).toHaveLength(1)
      expect(normalized.poolIsolationRules).toHaveLength(1)
      expect(normalized.currencyFxTables).toHaveLength(1)
    })
  })

  describe("持久化容错与 upsert 边界", () => {
    it("处理空白文件、BOM、非对象 JSON 根、SyntaxError 与带 EACCES 的 NotFound", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

      // 空白文件 -> 返回空配置
      readFileMock.mockResolvedValueOnce("   \n\t ")
      expect(await loadDeclarativeInvariants("/books/demo")).toEqual(createEmptyInvariantsConfig())

      // BOM + 合法 JSON
      readFileMock.mockResolvedValueOnce(`\uFEFF${JSON.stringify({ schemaVersion: 1, updatedAt: "t1" })}`)
      const bomCfg = await loadDeclarativeInvariants("/books/demo")
      expect(bomCfg.updatedAt).toBe("t1")

      // 合法 JSON 但根为数组 / null -> fail-closed
      readFileMock.mockResolvedValueOnce("[]")
      await expect(loadDeclarativeInvariants("/books/demo")).rejects.toThrow(/root must be a JSON object/)
      readFileMock.mockResolvedValueOnce("null")
      await expect(loadDeclarativeInvariants("/books/demo")).rejects.toThrow(/root must be a JSON object/)

      // SyntaxError 含 NotFound 字样也不误判为文件缺失
      readFileMock.mockRejectedValueOnce(new SyntaxError("NotFound unexpected token"))
      await expect(loadDeclarativeInvariants("/books/demo")).rejects.toThrow(/Failed to read/)

      // NotFound + EACCES 同时出现时不误判为文件缺失
      readFileMock.mockRejectedValueOnce(new Error("NotFound EACCES permission denied"))
      await expect(loadDeclarativeInvariants("/books/demo")).rejects.toThrow(/Failed to read/)

      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it("saveDeclarativeInvariants 自动填充空 updatedAt，upsert 校验非数组 patch 与省略 options", async () => {
      await saveDeclarativeInvariants("/books/demo", createEmptyInvariantsConfig(""))
      const [, payload] = writeFileAtomicMock.mock.calls[0]!
      const saved = JSON.parse(payload) as DeclarativeInvariantsConfig
      expect(saved.updatedAt.length).toBeGreaterThan(0)

      // patch 类别传非数组 -> 抛出 must be an array
      await expect(
        upsertDeclarativeInvariants("/books/demo", {
          conservationRules: "not-an-array",
        } as unknown as DeclarativeInvariantsPatch),
      ).rejects.toThrow(/must be an array/)

      // 省略 options 默认 merge=true 并自动生成 updatedAt
      readFileMock.mockResolvedValueOnce(
        JSON.stringify({
          ...createEmptyInvariantsConfig("2026-12-28T00:00:00.000Z"),
          conservationRules: [{ id: "c1", name: "旧守恒", terms: [{ key: "甲" }], expectedTotal: 10 }],
        }),
      )
      const autoMerged = await upsertDeclarativeInvariants("/books/demo", {
        conservationRules: [{ id: "c2", name: "新守恒", terms: [{ key: "乙" }], expectedTotal: 20 }],
      })
      expect(autoMerged.conservationRules.map((r) => r.id)).toEqual(["c1", "c2"])
      expect(autoMerged.updatedAt.length).toBeGreaterThan(0)
    })
  })

  describe("parseChineseOrArabicNumber 全分支边界", () => {
    it("覆盖溢出阿拉伯数字、正号中文、繁体、连续数字/裸百千/空小数/非法小数/非法亿万前部", () => {
      // 超大数字溢出为 Infinity -> 返回 null
      expect(parseChineseOrArabicNumber("9".repeat(310))).toBeNull()
      // 正号中文与负号中文
      expect(parseChineseOrArabicNumber("+三十")).toBe(30)
      expect(parseChineseOrArabicNumber("-三十")).toBe(-30)
      // 繁体與零
      expect(parseChineseOrArabicNumber("〇")).toBe(0)
      expect(parseChineseOrArabicNumber("兩億三萬〇五")).toBe(200_030_005)
      expect(parseChineseOrArabicNumber("三點五")).toBe(3.5)
      expect(parseChineseOrArabicNumber("三百")).toBe(300)
      expect(parseChineseOrArabicNumber("三万")).toBe(30_000)
      expect(parseChineseOrArabicNumber("三亿")).toBe(300_000_000)
      expect(parseChineseOrArabicNumber("2百")).toBe(200)
      expect(parseChineseOrArabicNumber("2萬")).toBe(20_000)
      expect(parseChineseOrArabicNumber("2億")).toBe(200_000_000)

      // 各类非法中文数字分支
      expect(parseChineseOrArabicNumber("一二")).toBeNull()
      expect(parseChineseOrArabicNumber("百")).toBeNull()
      expect(parseChineseOrArabicNumber("千")).toBeNull()
      expect(parseChineseOrArabicNumber("三点")).toBeNull()
      expect(parseChineseOrArabicNumber("三点十")).toBeNull()
      expect(parseChineseOrArabicNumber("三点a")).toBeNull()
      expect(parseChineseOrArabicNumber("百亿")).toBeNull()
      expect(parseChineseOrArabicNumber("百万")).toBeNull()
      expect(parseChineseOrArabicNumber("三亿百万")).toBeNull()
      expect(parseChineseOrArabicNumber("三万百")).toBeNull()
      expect(parseChineseOrArabicNumber("+")).toBeNull()
    })
  })

  describe("文本场景切分、指标抽取与规则评估边界", () => {
    it("覆盖场景分隔符开头、双空行/标题切场景、成语“一X”过滤、非法数字跳过与反向匹配重叠过滤", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        conservationRules: [
          {
            id: "cons-partial",
            name: "三项守恒",
            terms: [{ key: "东山户" }, { key: "桥西已签" }, { key: "桥西未签" }],
            expectedTotal: 100,
            activeChapters: [20, 10], // 倒序区间测试
          },
          {
            id: "cons-inactive",
            name: "未激活守恒",
            terms: [{ key: "甲" }, { key: "乙" }],
            expectedTotal: 10,
            activeChapters: [1, 5],
          },
        ],
        monotonicBoundRules: [
          {
            id: "mono-idiom",
            name: "道行单调",
            metricKey: "道行",
            monotonic: "non_decreasing",
            min: 0,
            activeChapters: [10, 20],
          },
          {
            id: "mono-down",
            name: "寿元不增",
            metricKey: "寿元",
            monotonic: "non_increasing",
            activeChapters: [10, 20],
          },
          {
            id: "mono-inactive",
            name: "未激活边界",
            metricKey: "灵气",
            min: 100,
            activeChapters: [1, 5],
          },
          {
            id: "mono-empty-label",
            name: "空白标签安全返回",
            metricKey: "   ",
            min: 0,
          },
        ],
      }

      const text = [
        "***", // 开头分隔符（hasContentInScene=false）
        "他道行一下顿悟，又道行一二，旁边还有一二个道行。", // 成语过滤 + 非法中文数字前向与反向过滤
        "3年道行是3年，道行：10，寿元：50，寿元：60。", // 反向/前向重叠过滤 + 同章内寿元增大触发 non_increasing 违例
        "",
        "", // 双空行切新场景
        "东山户 70，桥西已签 40。", // 3 项规则只出现 2 项但部分之和 110 > 100 -> 触发 partial 越界
        "# 第二节", // 标题切新场景
        "东山户 30。", // 仅 1 项 -> 不触发守恒
        "甲 20，乙 20，灵气 0。", // 未激活规则 -> 不触发
      ].join("\n")

      const report = evaluateDeclarativeInvariants({
        chapterNumber: 15.8, // 小数取 floor=15
        text,
        config,
      })

      expect(report.passed).toBe(false)
      expect(report.findings.some((f) => f.ruleId === "cons-partial" && f.evidence?.includes("partial("))).toBe(true)
      expect(report.findings.some((f) => f.ruleId === "mono-down" && f.kind === "monotonic" && f.message.includes("单调不增"))).toBe(true)
      expect(report.findings.some((f) => f.ruleId === "cons-inactive")).toBe(false)
      expect(report.findings.some((f) => f.ruleId === "mono-inactive")).toBe(false)
    })

    it("覆盖同场景同项多次提及下钻段落校验、冷却多规则同名去重/rule.id 查表/缺省章号/早于上次章号", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        conservationRules: [
          {
            id: "cons-para-drill",
            name: "段落守恒",
            terms: [{ key: "甲队" }, { key: "乙队" }],
            expectedTotal: 100,
          },
        ],
        cooldownRules: [
          { id: "cd-a", name: "技能A", triggerName: "星陨", minIntervalChapters: 5 },
          { id: "cd-b", name: "技能A副本", triggerName: "星陨", minIntervalChapters: 5 },
          { id: "cd-c", name: "无历史记录技能", triggerName: "雷印", minIntervalChapters: 5 },
        ],
      }

      // 场景 0 里甲队出现 2 次（段1完整守恒 40+60=100，段2仅出现甲队 80，段3 完整守恒 50+50=100）
      const drillText = [
        "甲队 40，乙队 60。",
        "甲队 80。",
        "甲队 50，乙队 50。",
        "他施展星陨与雷印。",
      ].join("\n")

      // 通过 priorTriggerChapters[rule.id] 查到上次章号，cd-a 违例，cd-b lastUsed=20 >= ch=12 跳过，cd-c lastUsed=undefined 跳过
      const res = evaluateDeclarativeInvariants({
        chapterNumber: 12,
        text: drillText,
        config,
        priorTriggerChapters: { "cd-a": 10, "cd-b": 20 },
      })
      expect(res.detectedTriggers).toEqual(["星陨", "雷印"])
      expect(res.findings).toHaveLength(1)
      expect(res.findings[0]!.ruleId).toBe("cd-a")
      expect(res.findings[0]!.kind).toBe("cooldown")

      // chapterNumber 非法（<=0 / NaN）归为 undefined：带 activeChapters 的规则跳过，冷却记录 detectedTriggers 但不报违例，且空文本直接通过
      const noChapter = evaluateDeclarativeInvariants({
        chapterNumber: 0,
        text: "星陨再现。甲队 20，乙队 30。",
        config: {
          ...config,
          conservationRules: [
            { id: "cons-active-skip", name: "区间守恒", terms: [{ key: "甲队" }, { key: "乙队" }], expectedTotal: 100, activeChapters: [1, 10] },
          ],
        },
        priorTriggerChapters: { 星陨: 10 },
      })
      expect(noChapter.detectedTriggers).toEqual(["星陨"])
      expect(noChapter.passed).toBe(true)

      const emptyText = evaluateDeclarativeInvariants({
        chapterNumber: Number.NaN,
        text: "",
        config,
      })
      expect(emptyText.passed).toBe(true)
      expect(emptyText.findings).toEqual([])
    })

    it("覆盖分章节禁词：allowList 含空串/多次命中/先豁免后越界、forbiddenTerms 含空串或在 allowList 中、重复拉丁词去重与默认 P0", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        chapterRangeProhibitions: [
          {
            id: "prohibit-edge",
            name: "禁词边界",
            chapterRange: [1, 10],
            forbiddenTerms: ["", "白名单词", "基因"],
            forbidLatinLetters: true,
            allowList: ["", "基因堂", "白名单词", "ok"],
          },
        ],
      }

      const text = [
        "路过基因堂与基因堂后，他谈起了基因改造，还说了两次 CPU 和 CPU 以及 OK 与 ok。",
        "基因堂里很安静，基因堂门外无人。",
      ].join("\n")

      const report = evaluateDeclarativeInvariants({
        chapterNumber: 5,
        text,
        config,
      })
      expect(report.passed).toBe(false)
      expect(report.blockingCount).toBe(2)
      expect(report.findings.map((f) => f.evidence)).toEqual([
        expect.stringContaining('term="基因"'),
        expect.stringContaining('latin="CPU"'),
      ])
    })
  })

  describe("collectPriorInvariantHistory 全分支覆盖", () => {
    it("覆盖空规则快退、多冷却规则同名取最大、lastUsedChapter >= currentChapter 排除、空文本/无效章号/activeChapters 跳过与无 currentChapter 上界", () => {
      // 1) 无 monotonic 且无 cooldown 规则直接返回空对象
      const emptyCfg = createEmptyInvariantsConfig()
      expect(
        collectPriorInvariantHistory([{ chapterNumber: 1, text: "道行100年" }], emptyCfg, 2),
      ).toEqual({ priorMetricValues: {}, priorTriggerChapters: {} })

      // 2) 多规则与复杂前序章节
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        monotonicBoundRules: [
          { id: "m1", name: "道行", metricKey: "道行", monotonic: "non_decreasing", activeChapters: [2, 10] },
          { id: "m2", name: "纯上下界无单调", metricKey: "银子", min: 0 },
        ],
        cooldownRules: [
          { id: "cd1", name: "剑诀1", triggerName: "剑诀", minIntervalChapters: 3, lastUsedChapter: 2 },
          { id: "cd2", name: "剑诀2", triggerName: "剑诀", minIntervalChapters: 3, lastUsedChapter: 5 },
          { id: "cd3", name: "未来章", triggerName: "剑诀", minIntervalChapters: 3, lastUsedChapter: 12 },
        ],
      }

      const chapters = [
        { chapterNumber: 0, text: "道行 999，剑诀。" }, // 无效章号 <= 0 -> 过滤
        { chapterNumber: Number.NaN, text: "道行 888。" }, // NaN -> 过滤
        { chapterNumber: 1, text: "道行 500。" }, // 不在 activeChapters [2,10] -> 跳过
        { chapterNumber: 2, text: "" }, // 空文本 -> 跳过
        { chapterNumber: 3, text: "道行 120，施展剑诀。" },
        { chapterNumber: 6, text: "道行 150，再次施展剑诀。" },
      ]

      // 指定 currentChapter=10：cd3(lastUsedChapter=12) 被排除，章节6的剑诀胜过 lastUsedChapter=5
      const bounded = collectPriorInvariantHistory(chapters, config, 10)
      expect(bounded.priorMetricValues).toEqual({ 道行: 150 })
      expect(bounded.priorTriggerChapters).toEqual({ 剑诀: 6 })

      // 省略 currentChapter：所有有效章节与 cd3(12) 均纳入
      const unbounded = collectPriorInvariantHistory(chapters, config)
      expect(unbounded.priorMetricValues).toEqual({ 道行: 150 })
      expect(unbounded.priorTriggerChapters).toEqual({ 剑诀: 12 })

      // 仅含 cooldown 规则（monotonicRules.length === 0）与仅含 monotonic 规则（cooldownRules.length === 0）
      const onlyCooldown = collectPriorInvariantHistory(
        [{ chapterNumber: 1, text: "施展剑诀。" }],
        {
          ...createEmptyInvariantsConfig(),
          cooldownRules: [{ id: "cd-only", name: "剑诀", triggerName: "剑诀", minIntervalChapters: 2 }],
        },
        5,
      )
      expect(onlyCooldown).toEqual({ priorMetricValues: {}, priorTriggerChapters: { 剑诀: 1 } })

      const onlyMonotonic = collectPriorInvariantHistory(
        [{ chapterNumber: 1, text: "寿元 80。" }],
        {
          ...createEmptyInvariantsConfig(),
          monotonicBoundRules: [{ id: "m-only", name: "寿元", metricKey: "寿元", monotonic: "non_increasing" }],
        },
        5,
      )
      expect(onlyMonotonic).toEqual({ priorMetricValues: { 寿元: 80 }, priorTriggerChapters: {} })
    })
  })
})
