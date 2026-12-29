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
  INVARIANTS_FILE,
  INVARIANTS_SCHEMA_VERSION,
  collectPriorInvariantHistory,
  createEmptyInvariantsConfig,
  evaluateDeclarativeInvariants,
  invariantsFilePath,
  loadDeclarativeInvariants,
  parseChineseOrArabicNumber,
  saveDeclarativeInvariants,
  upsertDeclarativeInvariants,
  type DeclarativeInvariantsConfig,
} from "./declarative-invariants"

const createDirectoryMock = vi.mocked(createDirectory)
const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)

describe("declarative-invariants", () => {
  beforeEach(() => {
    createDirectoryMock.mockReset().mockResolvedValue(undefined)
    readFileMock.mockReset().mockResolvedValue("")
    writeFileAtomicMock.mockReset().mockResolvedValue(undefined)
  })

  describe("parseChineseOrArabicNumber", () => {
    it("解析阿拉伯数字（千分位逗号、小数、正负号、中文量级后缀）", () => {
      expect(parseChineseOrArabicNumber("3920")).toBe(3920)
      expect(parseChineseOrArabicNumber("3,920")).toBe(3920)
      expect(parseChineseOrArabicNumber("12,345.67")).toBe(12345.67)
      expect(parseChineseOrArabicNumber("-50")).toBe(-50)
      expect(parseChineseOrArabicNumber("+12")).toBe(12)
      expect(parseChineseOrArabicNumber("3.5万")).toBe(35000)
      expect(parseChineseOrArabicNumber("2千")).toBe(2000)
      expect(parseChineseOrArabicNumber("1.2亿")).toBe(120_000_000)
    })

    it("解析常见中文数字与零占位、小数与负数", () => {
      expect(parseChineseOrArabicNumber("零")).toBe(0)
      expect(parseChineseOrArabicNumber("十")).toBe(10)
      expect(parseChineseOrArabicNumber("十一")).toBe(11)
      expect(parseChineseOrArabicNumber("二十一")).toBe(21)
      expect(parseChineseOrArabicNumber("一百零八")).toBe(108)
      expect(parseChineseOrArabicNumber("一千零二十")).toBe(1020)
      expect(parseChineseOrArabicNumber("三千九百二十")).toBe(3920)
      expect(parseChineseOrArabicNumber("三万零五十")).toBe(30050)
      expect(parseChineseOrArabicNumber("十二万三千四百五十六")).toBe(123456)
      expect(parseChineseOrArabicNumber("三千九")).toBe(3900)
      expect(parseChineseOrArabicNumber("两百")).toBe(200)
      expect(parseChineseOrArabicNumber("三点五")).toBe(3.5)
      expect(parseChineseOrArabicNumber("负五十")).toBe(-50)
    })

    it("非法输入返回 null", () => {
      expect(parseChineseOrArabicNumber("")).toBeNull()
      expect(parseChineseOrArabicNumber("   ")).toBeNull()
      expect(parseChineseOrArabicNumber("abc")).toBeNull()
      expect(parseChineseOrArabicNumber("三千abc")).toBeNull()
      expect(parseChineseOrArabicNumber("点五")).toBeNull()
      expect(parseChineseOrArabicNumber("三点五点二")).toBeNull()
      expect(parseChineseOrArabicNumber("负")).toBeNull()
    })
  })

  describe("存储读写与原子 upsert", () => {
    it("ENOENT 返回空配置且不抛错", async () => {
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
      readFileMock.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))

      const cfg = await loadDeclarativeInvariants("C:\\Books\\Demo")
      expect(cfg).toEqual(createEmptyInvariantsConfig())
      expect(INVARIANTS_FILE).toBe(".novel/invariants.json")
      expect(invariantsFilePath("C:\\Books\\Demo\\")).toBe("C:/Books/Demo/.novel/invariants.json")
      expect(infoSpy).toHaveBeenCalled()
      infoSpy.mockRestore()
    })

    it("损坏 JSON 或非 ENOENT 读取错误触发 fail-closed 抛错，upsert 绝不覆写损坏文件", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      readFileMock.mockResolvedValue("{corrupt json")

      await expect(loadDeclarativeInvariants("/books/demo")).rejects.toThrow(/Corrupt \.novel\/invariants\.json/)
      await expect(
        upsertDeclarativeInvariants("/books/demo", {
          cooldownRules: [{ id: "cd-1", name: "禁术", triggerName: "雷遁", minIntervalChapters: 3 }],
        }),
      ).rejects.toThrow(/Corrupt \.novel\/invariants\.json/)
      expect(writeFileAtomicMock).not.toHaveBeenCalled()

      readFileMock.mockRejectedValue(new Error("EACCES: permission denied"))
      await expect(loadDeclarativeInvariants("/books/demo")).rejects.toThrow(/Failed to read \.novel\/invariants\.json/)
      await expect(
        upsertDeclarativeInvariants("/books/demo", {
          cooldownRules: [{ id: "cd-1", name: "禁术", triggerName: "雷遁", minIntervalChapters: 3 }],
        }),
      ).rejects.toThrow(/Failed to read \.novel\/invariants\.json/)
      expect(writeFileAtomicMock).not.toHaveBeenCalled()

      readFileMock.mockRejectedValueOnce(new Error("NotFound (os error 2)"))
      const cfg = await loadDeclarativeInvariants("/books/demo")
      expect(cfg.schemaVersion).toBe(INVARIANTS_SCHEMA_VERSION)
      expect(cfg.conservationRules).toEqual([])
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it("saveDeclarativeInvariants 原子写盘并自动建目录", async () => {
      const cfg: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig("2026-12-28T00:00:00.000Z"),
        cooldownRules: [
          { id: "cd-1", name: "禁术冷却", triggerName: "焚血剑意", minIntervalChapters: 5, lastUsedChapter: 10 },
        ],
      }
      await saveDeclarativeInvariants("/books/demo", cfg)
      expect(createDirectoryMock).toHaveBeenCalledWith("/books/demo/.novel")
      expect(writeFileAtomicMock).toHaveBeenCalledTimes(1)
      const [path, payload] = writeFileAtomicMock.mock.calls[0]!
      expect(path).toBe("/books/demo/.novel/invariants.json")
      const parsed = JSON.parse(payload) as DeclarativeInvariantsConfig
      expect(parsed.cooldownRules).toHaveLength(1)
      expect(parsed.cooldownRules[0]!.id).toBe("cd-1")
    })

    it("upsertDeclarativeInvariants 支持按 id 合并与全量替换并拒绝非法 patch", async () => {
      const initial: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig("2026-12-28T00:00:00.000Z"),
        cooldownRules: [
          { id: "cd-1", name: "旧冷却", triggerName: "雷遁", minIntervalChapters: 3 },
          { id: "cd-2", name: "保留冷却", triggerName: "冰封", minIntervalChapters: 4 },
        ],
      }
      readFileMock.mockResolvedValueOnce(JSON.stringify(initial))

      const merged = await upsertDeclarativeInvariants(
        "/books/demo",
        {
          cooldownRules: [{ id: "cd-1", name: "新冷却", triggerName: "雷遁", minIntervalChapters: 6 }],
        },
        { merge: true, now: "2026-12-28T01:00:00.000Z" },
      )
      expect(merged.cooldownRules).toHaveLength(2)
      expect(merged.cooldownRules[0]!.minIntervalChapters).toBe(6)
      expect(merged.cooldownRules[1]!.id).toBe("cd-2")

      const replaced = await upsertDeclarativeInvariants(
        "/books/demo",
        {
          cooldownRules: [{ id: "cd-3", name: "唯一冷却", triggerName: "剑阵", minIntervalChapters: 8 }],
        },
        { merge: false, now: "2026-12-28T02:00:00.000Z" },
      )
      expect(replaced.cooldownRules).toHaveLength(1)
      expect(replaced.cooldownRules[0]!.id).toBe("cd-3")

      await expect(
        upsertDeclarativeInvariants("/books/demo", {
          cooldownRules: [{ id: "", name: "坏规则", triggerName: "x", minIntervalChapters: 0 }],
        }),
      ).rejects.toThrow(/failed validation/)
    })
  })

  describe("evaluateDeclarativeInvariants", () => {
    it("守恒规则：三项之和等于 3920 通过，偏差或单项超限触发 P0", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        conservationRules: [
          {
            id: "cons-households",
            name: "两村户数守恒",
            terms: [
              { key: "东山户", aliases: ["东山"], unit: "户" },
              { key: "桥西已签", aliases: ["已签"], unit: "户" },
              { key: "桥西未签", aliases: ["未签"], unit: "户" },
            ],
            expectedTotal: 3920,
            tolerance: 0,
          },
        ],
      }

      const passReport = evaluateDeclarativeInvariants({
        chapterNumber: 12,
        text: "账房核对完毕：东山户一千八百二十户，桥西已签 1,200 户，桥西未签九百户。",
        config,
      })
      expect(passReport.passed).toBe(true)
      expect(passReport.blockingCount).toBe(0)
      expect(passReport.extractedMetrics).toEqual({ 东山户: 1820, 桥西已签: 1200, 桥西未签: 900 })

      const mismatchReport = evaluateDeclarativeInvariants({
        chapterNumber: 12,
        text: "账房核对完毕：东山户 1,820 户，桥西已签 1,300 户，桥西未签 900 户。",
        config,
      })
      expect(mismatchReport.passed).toBe(false)
      expect(mismatchReport.blockingCount).toBe(1)
      expect(mismatchReport.findings[0]!.kind).toBe("conservation")
      expect(mismatchReport.findings[0]!.lineNumber).toBe(1)

      const overflowReport = evaluateDeclarativeInvariants({
        chapterNumber: 12,
        text: "斥候误报：东山户共计四千零一十户。",
        config,
      })
      expect(overflowReport.passed).toBe(false)
      expect(overflowReport.findings[0]!.kind).toBe("conservation")
      expect(overflowReport.findings[0]!.evidence).toContain("4010")
    })

    it("单调性与上下界规则：校验单调不减、上限 <= 3、下限 >= 0 及反向槽位表述", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        monotonicBoundRules: [
          { id: "mono-dao", name: "永久道行不减", metricKey: "永久道行", aliases: ["道行"], unit: "年", monotonic: "non_decreasing" },
          { id: "bound-slots", name: "激活槽位上限", metricKey: "同时激活槽位", aliases: ["槽位"], max: 3 },
          { id: "bound-silver", name: "现银不为负", metricKey: "现银结余", aliases: ["现银"], unit: "两", min: 0 },
        ],
      }

      const badReport = evaluateDeclarativeInvariants({
        chapterNumber: 18,
        text: [
          "他内视丹田，永久道行跌回八十年。",
          "识海里强行亮起四个槽位，灵力几乎崩散。",
          "翻开账本一看，现银结余：-50两。",
        ].join("\n"),
        config,
        priorMetricValues: { 永久道行: 100 },
      })

      expect(badReport.passed).toBe(false)
      expect(badReport.blockingCount).toBe(3)
      expect(badReport.findings.map((f) => f.kind)).toEqual(["monotonic", "bounds", "bounds"])
      expect(badReport.findings.map((f) => f.lineNumber)).toEqual([1, 2, 3])
      expect(badReport.extractedMetrics).toEqual({ 永久道行: 80, 同时激活槽位: 4, 现银结余: -50 })

      const okReport = evaluateDeclarativeInvariants({
        chapterNumber: 19,
        text: "永久道行已达一百二十年，同时激活槽位：3个，现银结余 240 两。现银的事一点没提。",
        config,
        priorMetricValues: { 永久道行: 100 },
      })
      expect(okReport.passed).toBe(true)
      expect(okReport.extractedMetrics).toEqual({ 永久道行: 120, 同时激活槽位: 3, 现银结余: 240 })
    })

    it("冷却规则：间隔不足触发 P0，达到最小间隔放行并记录 detectedTriggers", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        cooldownRules: [
          { id: "cd-sword", name: "太初剑匣冷却", triggerName: "太初剑匣", aliases: ["剑匣全开"], minIntervalChapters: 5, lastUsedChapter: 10 },
        ],
      }

      const tooSoon = evaluateDeclarativeInvariants({
        chapterNumber: 13,
        text: "危急关头，他不得不再度令剑匣全开。",
        config,
      })
      expect(tooSoon.passed).toBe(false)
      expect(tooSoon.detectedTriggers).toEqual(["太初剑匣"])
      expect(tooSoon.findings[0]!.kind).toBe("cooldown")
      expect(tooSoon.findings[0]!.lineNumber).toBe(1)

      const cooledDown = evaluateDeclarativeInvariants({
        chapterNumber: 15,
        text: "五章休养之后，太初剑匣终于恢复灵韵。",
        config,
        priorTriggerChapters: { 太初剑匣: 10 },
      })
      expect(cooledDown.passed).toBe(true)
      expect(cooledDown.detectedTriggers).toEqual(["太初剑匣"])
    })

    it("分章节禁词与拉丁字母校验：支持章节范围、allowList 豁免与精确行号", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        chapterRangeProhibitions: [
          {
            id: "prohibit-early-scifi",
            name: "前112章禁科幻词与拉丁字母",
            chapterRange: [1, 112],
            forbiddenTerms: ["量子", "人工智能", "基因"],
            forbidLatinLetters: true,
            allowList: ["OK", "基因堂"],
            severity: "P0",
          },
          {
            id: "prohibit-warn",
            name: "提示级禁词",
            chapterRange: [1, 112],
            forbiddenTerms: ["系统面板"],
            severity: "P1",
          },
        ],
      }

      const text = [
        "第一行很正常，路过基因堂与 OK 标记都应豁免。",
        "第二行却突然提到量子跃迁。",
        "第三行不小心混入了 CPU 与系统面板。",
      ].join("\n")

      const inRange = evaluateDeclarativeInvariants({ chapterNumber: 50, text, config })
      expect(inRange.passed).toBe(false)
      expect(inRange.blockingCount).toBe(2)
      expect(inRange.warningCount).toBe(1)
      expect(inRange.findings.map((f) => ({ line: f.lineNumber, sev: f.severity }))).toEqual([
        { line: 2, sev: "P0" },
        { line: 3, sev: "P0" },
        { line: 3, sev: "P1" },
      ])

      const outOfRange = evaluateDeclarativeInvariants({ chapterNumber: 120, text, config })
      expect(outOfRange.passed).toBe(true)
      expect(outOfRange.findings).toEqual([])
    })
  })

  describe("collectPriorInvariantHistory", () => {
    it("聚合前序章节的单调极值（non_decreasing 取 max / non_increasing 取 min）与冷却触发最近章号", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        monotonicBoundRules: [
          { id: "m-up", name: "灵石不减", metricKey: "灵石", unit: "块", monotonic: "non_decreasing" },
          { id: "m-down", name: "寿元不增", metricKey: "剩余寿元", aliases: ["寿元"], unit: "年", monotonic: "non_increasing" },
        ],
        cooldownRules: [
          { id: "cd-card", name: "底牌冷却", triggerName: "底牌", aliases: ["压箱底牌"], minIntervalChapters: 5 },
          { id: "cd-seed", name: "旧禁术冷却", triggerName: "焚血诀", minIntervalChapters: 4, lastUsedChapter: 3 },
        ],
      }

      const history = collectPriorInvariantHistory(
        [
          { chapterNumber: 3, text: "他清点袋中灵石：80块，剩余寿元仅剩8年。压箱底牌被逼出。" },
          { chapterNumber: 1, text: "初入宗门，灵石：100块，剩余寿元10年。祭出焚血诀。" },
          { chapterNumber: 2, text: "苦战过后，剩余寿元降至7年。" },
          { chapterNumber: 4, text: "第4章本身应被严格排除：灵石：999块，底牌再出。" },
        ],
        config,
        4,
      )

      expect(history.priorMetricValues).toEqual({
        灵石: 100,
        剩余寿元: 7,
      })
      expect(history.priorTriggerChapters).toEqual({
        底牌: 3,
        焚血诀: 3,
      })
    })
  })

  describe("Issue #112 (#101) parser edges, scene/paragraph conservation, single-letter Latin, BOM & missing chapterNumber", () => {
    it("parseChineseOrArabicNumber 正确处理亿/万尾位缩写（三亿五=350000000、三万五=35000、三亿零五=300000005）", () => {
      expect(parseChineseOrArabicNumber("三亿五")).toBe(350_000_000)
      expect(parseChineseOrArabicNumber("三亿零五")).toBe(300_000_005)
      expect(parseChineseOrArabicNumber("三万五")).toBe(35_000)
      expect(parseChineseOrArabicNumber("三亿两万五")).toBe(300_025_000)
      expect(parseChineseOrArabicNumber("三亿五千万")).toBe(350_000_000)
      expect(parseChineseOrArabicNumber("三千五")).toBe(3_500)
      expect(parseChineseOrArabicNumber("亿五")).toBeNull()
      expect(parseChineseOrArabicNumber("万五")).toBeNull()
    })

    it("守恒规则在多处提及时按场景/段落粒度校验，避免回忆旧值与现况新值错配，同时保留单次提及全章兜底", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        conservationRules: [
          {
            id: "qiaoxi-households",
            name: "总户数守恒",
            terms: [{ key: "东山户" }, { key: "桥西已签" }, { key: "桥西未签" }],
            expectedTotal: 3920,
          },
        ],
      }

      // 场景1回忆完整守恒(1500+1400+1020=3920)，场景2只报新进度(桥西已签1600+桥西未签1000=2600<=3920) -> 不应误把场景1的东山户1500拼入场景2导致4100误报
      const multiSceneText = [
        "回忆上月账册，东山户1500户，桥西已签1400户，桥西未签1020户。",
        "***",
        "今夜再核新册，桥西已签1600户，桥西未签1000户。",
      ].join("\n")
      const multiSceneRes = evaluateDeclarativeInvariants({ chapterNumber: 20, text: multiSceneText, config })
      expect(multiSceneRes.passed).toBe(true)

      // 同一场景内前后两段各自核算（段1=3920，段2仅提两项=2600）也不误报
      const multiParaText = [
        "月初账面：东山户1500户，桥西已签1400户，桥西未签1020户。",
        "月底复盘：桥西已签1600户，桥西未签1000户。",
      ].join("\n")
      expect(evaluateDeclarativeInvariants({ chapterNumber: 20, text: multiParaText, config }).passed).toBe(true)

      // 若同一段落内真正不守恒（1500+1600+1020=4120 != 3920）必须精确检出
      const realBadParaText = [
        "月初账面：东山户1500户，桥西已签1400户，桥西未签1020户。",
        "月底复盘：东山户1500户，桥西已签1600户，桥西未签1020户。",
      ].join("\n")
      const realBadRes = evaluateDeclarativeInvariants({ chapterNumber: 20, text: realBadParaText, config })
      expect(realBadRes.passed).toBe(false)
      expect(realBadRes.findings[0]?.lineNumber).toBe(2)

      // 单次提及分散在多段时保留全章兜底校验
      const singleMentionSpread = ["东山户1500户。", "桥西已签1400户。", "桥西未签1100户。"].join("\n\n")
      expect(evaluateDeclarativeInvariants({ chapterNumber: 20, text: singleMentionSpread, config }).passed).toBe(false)
    })

    it("支持单字母拉丁标识符禁词检测、自动剥离 UTF-8 BOM，且 chapterNumber 缺省时跳过分章节禁词", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        chapterRangeProhibitions: [
          {
            id: "no-latin-early",
            name: "前20章禁拉丁字母",
            chapterRange: [1, 20],
            forbiddenTerms: ["系统"],
            forbidLatinLetters: true,
            allowList: ["S"],
            severity: "P0",
          },
        ],
        monotonicBoundRules: [
          { id: "bound-silver", name: "现银非负", metricKey: "现银", min: 0 },
        ],
      }

      const bomText = "\uFEFF他晋升为 A 级灵脉，旁人却说 X 级与 S 级不同。"
      const ch5 = evaluateDeclarativeInvariants({ chapterNumber: 5, text: bomText, config })
      expect(ch5.passed).toBe(false)
      expect(ch5.findings.map((f) => f.evidence)).toEqual(
        expect.arrayContaining([expect.stringContaining('latin="A"'), expect.stringContaining('latin="X"')]),
      )
      expect(ch5.findings.some((f) => f.evidence?.includes('latin="S"'))).toBe(false)

      // chapterNumber 缺省时跳过 chapterRangeProhibitions，不按第 1 章误伤 [1, 20]；但全局上下界仍生效
      const missingChapter = evaluateDeclarativeInvariants({
        text: "\uFEFF系统提示 A 级任务，现银 -10 两。",
        config,
      })
      expect(missingChapter.findings.some((f) => f.kind === "chapter_prohibition")).toBe(false)
      expect(missingChapter.findings.some((f) => f.kind === "bounds")).toBe(true)
    })
  })

  describe("Issue #155.2: LoadoutSlotRule / PoolIsolationRule / CurrencyFxTable", () => {
    it("LoadoutSlotRule：检出槽位超限、互斥双持、多孔法器误装与未随身携带物品误用", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        loadoutSlotRules: [
          {
            id: "loadout-main",
            name: "主角法器装配规则",
            character: "林渊",
            maxSlots: 2,
            trackedItems: ["青霜剑", "玄铁盾", "烈火印", "玄铁重剑", "裂天巨斧", "三号印", "五号印", "寒玉佩"],
            exclusiveGroups: [["玄铁重剑", "裂天巨斧"]],
            slots: [
              {
                slotId: "三号孔",
                aliases: ["3号孔"],
                allowedItems: ["三号印"],
                forbiddenItems: ["五号印"],
                maxItems: 1,
              },
            ],
            enforceCarriedState: true,
          },
          {
            id: "loadout-pei",
            name: "裴玄度法器生命周期",
            character: "裴玄度",
            enforceCarriedState: true,
          },
        ],
      }

      const ledger = {
        entries: [
          {
            item: "寒玉佩",
            currentHolder: "林渊",
            holderEntityId: "林渊",
            locationNote: "镖局库房",
            itemState: "stowed" as const,
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "镇魂符",
            currentHolder: "裴玄度(已掰断激发)",
            acquiredChapter: 2,
            transferHistory: [],
          },
          {
            item: "青霜剑",
            currentHolder: "林渊",
            holderEntityId: "林渊",
            locationNote: "随身携带",
            itemState: "carried" as const,
            acquiredChapter: 1,
            transferHistory: [],
          },
        ],
        lastUpdated: "2026-12-29T00:00:00.000Z",
      }

      const badText = [
        "林渊同时佩戴青霜剑、玄铁盾和烈火印迎敌。",
        "危急之下，他双持玄铁重剑与裂天巨斧劈向敌阵。",
        "他又将五号印嵌入三号孔中企图强行催动。",
        "眼见剑气袭来，林渊随手祭出寒玉佩护体。",
        "另一侧，裴玄度再度催动镇魂符压阵。",
      ].join("\n")

      const badReport = evaluateDeclarativeInvariants({
        chapterNumber: 30,
        text: badText,
        config,
        resourceLedger: ledger,
      })
      expect(badReport.passed).toBe(false)
      expect(badReport.blockingCount).toBe(5)
      expect(badReport.findings.every((f) => f.kind === "loadout_slot")).toBe(true)
      expect(badReport.findings.map((f) => f.lineNumber)).toEqual([1, 2, 3, 4, 5])
      expect(badReport.findings[3]!.evidence).toContain("itemState=stowed")
      expect(badReport.findings[3]!.evidence).toContain("locationNote=镖局库房")
      expect(badReport.findings[4]!.evidence).toContain("itemState=destroyed")

      const okText = [
        "林渊手持青霜剑与玄铁盾稳住阵脚。",
        "随后他收起玄铁重剑，换出裂天巨斧劈开石门。",
        "他按规矩将三号印嵌入三号孔中。",
        "林渊先从镖局库房取回寒玉佩，再祭出寒玉佩护住心脉。",
        "他想起镇魂符早已毁在昨日一战。",
      ].join("\n")

      const okReport = evaluateDeclarativeInvariants({
        chapterNumber: 30,
        text: okText,
        config,
        resourceLedger: ledger,
      })
      expect(okReport.passed).toBe(true)
      expect(okReport.findings).toEqual([])

      // 跨行显式“同时”叠加突破槽位上限也应精准检出
      const multiLineOverload = evaluateDeclarativeInvariants({
        chapterNumber: 30,
        text: "林渊手持青霜剑与玄铁盾稳住阵脚。\n他同时催动烈火印轰向敌阵。",
        config,
        resourceLedger: ledger,
      })
      expect(multiLineOverload.passed).toBe(false)
      expect(multiLineOverload.findings[0]?.lineNumber).toBe(2)
      expect(multiLineOverload.findings[0]?.kind).toBe("loadout_slot")
    })

    it("PoolIsolationRule：拦截未经授权的跨池支取/受保护池直扣/混称，放行显式审批划转", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        poolIsolationRules: [
          {
            id: "pool-funds",
            name: "公私资金池隔离",
            pools: [
              { poolId: "personal", name: "个人私账", aliases: ["私账", "私房钱"] },
              { poolId: "sect", name: "宗门公库", aliases: ["公库", "托管专户"], restrictedPurposes: ["个人挥霍"] },
            ],
            authorizedTransferPhrases: ["经长老批准划转", "签署公私划账凭据"],
          },
          {
            id: "pool-energy",
            name: "双能量池隔离",
            pools: [
              { poolId: "permanent_dao", name: "永久道行池", aliases: ["永久道行"], forbidDirectDrawdown: true },
              { poolId: "rechargeable_qi", name: "可充灵息池", aliases: ["可充灵息"] },
            ],
          },
        ],
      }

      const badText = [
        "林渊径直从宗门公库支取五百两填补个人私账亏空。",
        "他偷偷动用托管专户资金用于个人挥霍。",
        "强行施展禁术，直接扣除十年永久道行。",
        "旁人竟把永久道行池与可充灵息池混为一谈。",
      ].join("\n")

      const badReport = evaluateDeclarativeInvariants({ chapterNumber: 40, text: badText, config })
      expect(badReport.passed).toBe(false)
      expect(badReport.blockingCount).toBe(4)
      expect(badReport.findings.every((f) => f.kind === "pool_isolation")).toBe(true)
      expect(badReport.findings.map((f) => f.lineNumber)).toEqual([1, 2, 3, 4])

      const okText = [
        "经长老批准划转后，账房从宗门公库拨付五百两转入林渊个人私账。",
        "宗门铁律写明：永久道行池永不扣血，且不可与可充灵息池混为一谈，斗法只消耗可充灵息。",
      ].join("\n")

      const okReport = evaluateDeclarativeInvariants({ chapterNumber: 40, text: okText, config })
      expect(okReport.passed).toBe(true)
      expect(okReport.findings).toEqual([])
    })

    it("CurrencyFxTable：检出跨币种换算错账，支持固定汇率、容差与浮动区间且不误报资产清单", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        currencyFxTables: [
          {
            id: "fx-main",
            name: "大周与修真界多轨汇率表",
            baseCurrency: "铜钱",
            currencies: [
              { currency: "铜钱", aliases: ["文", "文钱", "铜板"], rateToBase: 1 },
              { currency: "银两", aliases: ["银子", "白银"], rateToBase: 1000 },
              { currency: "灵石", aliases: ["下品灵石"], rateToBase: 100_000 },
              { currency: "金币", rateToBase: 33_000, minRateToBase: 32_000, maxRateToBase: 34_000 },
            ],
            relativeTolerance: 0.01,
            absoluteTolerance: 1,
          },
        ],
      }

      const badText = [
        "掌柜把 3 枚灵石折算成 500 两银子记在账上。",
        "伙计声称二两银子可兑换三千文铜钱。",
        "黑市把 2 枚金币换了 90 两白银。",
      ].join("\n")

      const badReport = evaluateDeclarativeInvariants({ chapterNumber: 55, text: badText, config })
      expect(badReport.passed).toBe(false)
      expect(badReport.blockingCount).toBe(3)
      expect(badReport.findings.every((f) => f.kind === "currency_fx")).toBe(true)
      expect(badReport.findings.map((f) => f.lineNumber)).toEqual([1, 2, 3])
      expect(badReport.findings[0]!.evidence).toContain("expected=300银两")
      expect(badReport.findings[1]!.evidence).toContain("expected=2000铜钱")

      const okText = [
        "掌柜将三块灵石折合三百两银子，分毫不差。",
        "二两银子正好兑换两千文铜钱，两百两银子换得二块灵石。",
        "市价波动下，3 枚金币折合 100 两银子（在浮动与取整容差内）。",
        "他打开行囊，里面装着 3 块灵石和 500 两银子，另付 1 块灵石买药后找回 20 两银子。",
      ].join("\n")

      const okReport = evaluateDeclarativeInvariants({ chapterNumber: 55, text: okText, config })
      expect(okReport.passed).toBe(true)
      expect(okReport.findings).toEqual([])
    })

    it("upsertDeclarativeInvariants 支持 3 类新规则合并/校验并在省略时保持向后兼容", async () => {
      const merged = await upsertDeclarativeInvariants(
        "/books/demo",
        {
          loadoutSlotRules: [{ id: "ls-1", name: "槽位1", maxSlots: 2, trackedItems: ["剑", "盾", "印"] }],
          poolIsolationRules: [
            {
              id: "pi-1",
              name: "双池1",
              pools: [
                { poolId: "a", name: "私账" },
                { poolId: "b", name: "公库" },
              ],
            },
          ],
          currencyFxTables: [
            {
              id: "fx-1",
              name: "汇率1",
              baseCurrency: "铜钱",
              currencies: [
                { currency: "铜钱", rateToBase: 1 },
                { currency: "银两", rateToBase: 1000 },
              ],
            },
          ],
        },
        { merge: true, now: "2026-12-29T00:00:00.000Z" },
      )
      expect(merged.loadoutSlotRules).toHaveLength(1)
      expect(merged.poolIsolationRules).toHaveLength(1)
      expect(merged.currencyFxTables).toHaveLength(1)

      await expect(
        upsertDeclarativeInvariants("/books/demo", {
          currencyFxTables: [
            {
              id: "fx-bad",
              name: "缺第二币种",
              baseCurrency: "铜钱",
              currencies: [{ currency: "铜钱", rateToBase: 1 }],
            },
          ],
        }),
      ).rejects.toThrow(/currencyFxTables\[0\] failed validation/)
    })

    it("Issue #191.3: 修复卸装极性反转、跨分句命名槽位误报与单字合/值汇率误报", () => {
      const config: DeclarativeInvariantsConfig = {
        ...createEmptyInvariantsConfig(),
        loadoutSlotRules: [
          {
            id: "loadout-unequip",
            name: "卸装与分句槽位规则",
            character: "林渊",
            maxSlots: 2,
            trackedItems: ["青霜剑", "玄铁盾", "烈火印", "寒玉佩", "三号印", "五号印"],
            slots: [
              {
                slotId: "三号孔",
                allowedItems: ["三号印"],
                forbiddenItems: ["五号印"],
                maxItems: 1,
              },
            ],
          },
          {
            id: "loadout-single",
            name: "单槽卸装规则",
            character: "陈砚",
            maxSlots: 1,
            trackedItems: ["玄铁剑", "破风刀"],
          },
        ],
        currencyFxTables: [
          {
            id: "fx-tight",
            name: "紧缩汇率表",
            baseCurrency: "铜钱",
            currencies: [
              { currency: "铜钱", aliases: ["文"], rateToBase: 1 },
              { currency: "银两", aliases: ["银子"], rateToBase: 1000 },
              { currency: "灵石", rateToBase: 100_000 },
            ],
          },
        ],
      }

      // 1) 卸装移除被卸物品并保留其余物品：收起青霜剑后仍剩玄铁盾，再同时催动烈火印（共2件）合法；继续叠加寒玉佩（第3件）才触发超限，且保留的是玄铁盾而非青霜剑
      const unequipOk = evaluateDeclarativeInvariants({
        chapterNumber: 31,
        text: [
          "林渊手持青霜剑与玄铁盾稳住阵脚。",
          "林渊收起青霜剑。",
          "林渊同时催动烈火印迎敌。",
          "陈砚手持玄铁剑试招。",
          "陈砚卸下玄铁剑。",
          "陈砚同时握着破风刀护身。",
        ].join("\n"),
        config,
      })
      expect(unequipOk.passed).toBe(true)
      expect(unequipOk.findings).toEqual([])

      const unequipThenOverload = evaluateDeclarativeInvariants({
        chapterNumber: 31,
        text: [
          "林渊手持青霜剑与玄铁盾稳住阵脚。",
          "林渊收起青霜剑。",
          "林渊同时催动烈火印迎敌。",
          "林渊同时祭出寒玉佩护体。",
        ].join("\n"),
        config,
      })
      expect(unequipThenOverload.passed).toBe(false)
      expect(unequipThenOverload.findings).toHaveLength(1)
      expect(unequipThenOverload.findings[0]?.lineNumber).toBe(4)
      expect(unequipThenOverload.findings[0]?.evidence).toContain("玄铁盾")
      expect(unequipThenOverload.findings[0]?.evidence).not.toContain("青霜剑")

      // 2) 命名槽位按分句隔离：另一分句手握五号印不误报为装入三号孔
      const crossClauseSlotOk = evaluateDeclarativeInvariants({
        chapterNumber: 31,
        text: "林渊将三号印嵌入三号孔，左手另握着五号印备用。",
        config,
      })
      expect(crossClauseSlotOk.passed).toBe(true)

      const sameClauseSlotBad = evaluateDeclarativeInvariants({
        chapterNumber: 31,
        text: "林渊同时将三号印与五号印嵌入三号孔。",
        config,
      })
      expect(sameClauseSlotBad.passed).toBe(false)
      expect(sameClauseSlotBad.findings.some((f) => f.evidence?.includes("forbiddenItem=五号印"))).toBe(true)

      // 3) 汇率连接词剔除裸单字「合」「值」，普通词「合作/合理/值得」不误报，显式「约合/价值」仍精准检出
      const fxNormalWordsOk = evaluateDeclarativeInvariants({
        chapterNumber: 31,
        text: [
          "林渊出 3 块灵石，合作方另出 500 两银子。",
          "这 3 块灵石合理分配，另备 500 两银子备用。",
          "花 3 块灵石买下此药，值得再添 500 两银子。",
        ].join("\n"),
        config,
      })
      expect(fxNormalWordsOk.passed).toBe(true)

      const fxExplicitBad = evaluateDeclarativeInvariants({
        chapterNumber: 31,
        text: [
          "账房记下 3 块灵石约合 500 两银子。",
          "掌柜声称 3 块灵石价值 500 两银子。",
        ].join("\n"),
        config,
      })
      expect(fxExplicitBad.passed).toBe(false)
      expect(fxExplicitBad.blockingCount).toBe(2)
    })
  })
})
