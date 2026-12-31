// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import { parseChineseOrArabicNumber } from "./declarative-invariants"
import {
  evaluateCommerceInvariants,
  normalizeCurrencyFxTable,
  normalizeLoadoutSlotRule,
  normalizePoolIsolationRule,
  type CurrencyFxTable,
  type LoadoutSlotRule,
  type PoolIsolationRule,
} from "./declarative-invariants-commerce"

function makeScopes(lines: readonly string[], sceneOverrides?: Record<number, number>): Array<{ sceneIndex: number; paraIndex: number }> {
  return lines.map((_, idx) => ({
    sceneIndex: sceneOverrides?.[idx] ?? 0,
    paraIndex: idx + 1,
  }))
}

describe("declarative-invariants-commerce (branch & edge coverage)", () => {
  describe("normalizeLoadoutSlotRule", () => {
    it("拒绝非对象、缺字段与无约束且关闭携带校验的规则", () => {
      expect(normalizeLoadoutSlotRule(null)).toBeNull()
      expect(normalizeLoadoutSlotRule([])).toBeNull()
      expect(normalizeLoadoutSlotRule("bad")).toBeNull()
      expect(normalizeLoadoutSlotRule({ name: "无ID" })).toBeNull()
      expect(normalizeLoadoutSlotRule({ id: "  ", name: "空白ID" })).toBeNull()
      expect(normalizeLoadoutSlotRule({ id: "r1", name: "" })).toBeNull()
      expect(
        normalizeLoadoutSlotRule({
          id: "r-noop",
          name: "全空规则",
          enforceCarriedState: false,
          maxSlots: 0,
          exclusiveGroups: [["仅一件"], "not-array"],
          slots: [null, {}, { slotId: "  " }],
        }),
      ).toBeNull()
    })

    it("规范化完整字段、过滤非法槽位/互斥组、归一化倒序章节区间与非法严重度", () => {
      const full = normalizeLoadoutSlotRule({
        id: " ls-full ",
        name: " 完整装配 ",
        character: " 林渊 ",
        characterAliases: ["渊哥", "渊哥", "", 123],
        maxSlots: 2.9,
        trackedItems: ["青霜剑", "青霜剑", "玄铁盾", "  "],
        exclusiveGroups: [["重剑", "巨斧", "重剑"], ["单件"], 42],
        slots: [
          null,
          { slotId: "" },
          {
            slotId: " 三号孔 ",
            aliases: ["3号孔", "3号孔"],
            allowedItems: ["三号印"],
            forbiddenItems: ["五号印"],
            maxItems: 2.7,
          },
          {
            slotId: "主手",
            maxItems: 0,
          },
        ],
        enforceCarriedState: true,
        activeChapters: [20, 5],
        severity: "P1",
      })

      expect(full).toEqual({
        id: "ls-full",
        name: "完整装配",
        character: "林渊",
        characterAliases: ["渊哥"],
        maxSlots: 2,
        trackedItems: ["青霜剑", "玄铁盾"],
        exclusiveGroups: [["重剑", "巨斧"]],
        slots: [
          {
            slotId: "三号孔",
            aliases: ["3号孔"],
            allowedItems: ["三号印"],
            forbiddenItems: ["五号印"],
            maxItems: 2,
          },
          {
            slotId: "主手",
          },
        ],
        enforceCarriedState: true,
        activeChapters: [5, 20],
        severity: "P1",
      })

      const minimal = normalizeLoadoutSlotRule({
        id: "ls-min",
        name: "仅默认携带检查",
        maxSlots: Number.NaN,
        activeChapters: [1],
        severity: "P2",
      })
      expect(minimal).toEqual({
        id: "ls-min",
        name: "仅默认携带检查",
      })

      const badRange = normalizeLoadoutSlotRule({
        id: "ls-range",
        name: "非法章节区间",
        maxSlots: 1,
        activeChapters: [0, 5],
        severity: "P0",
      })
      expect(badRange).toEqual({
        id: "ls-range",
        name: "非法章节区间",
        maxSlots: 1,
        severity: "P0",
      })

      const orderedRange = normalizeLoadoutSlotRule({
        id: "ls-ordered",
        name: "正序章节区间",
        maxSlots: 1,
        activeChapters: [3, 9],
      })
      expect(orderedRange?.activeChapters).toEqual([3, 9])
    })
  })

  describe("normalizePoolIsolationRule", () => {
    it("拒绝非法结构与仅单池且无保护策略的规则", () => {
      expect(normalizePoolIsolationRule(null)).toBeNull()
      expect(normalizePoolIsolationRule([])).toBeNull()
      expect(normalizePoolIsolationRule({ id: "p1", name: "无池" })).toBeNull()
      expect(normalizePoolIsolationRule({ id: "", name: "缺ID", pools: [] })).toBeNull()
      expect(normalizePoolIsolationRule({ id: "p1", name: "", pools: [] })).toBeNull()
      expect(
        normalizePoolIsolationRule({
          id: "p-single-unprotected",
          name: "单普通池",
          pools: [null, { poolId: "a" }, { name: "无ID" }, { poolId: "a", name: "私账" }],
        }),
      ).toBeNull()
    })

    it("允许单受保护池并完整规范化所有可选字段", () => {
      const singleProtected = normalizePoolIsolationRule({
        id: "pi-single",
        name: "受保护单池",
        pools: [{ poolId: "dao", name: "永久道行池", aliases: ["道行池"], forbidDirectDrawdown: true }],
        forbidCrossPoolDrawdown: false,
        forbidConflation: false,
        authorizedTransferPhrases: ["宗主手谕"],
        activeChapters: [10, 2],
        severity: "P1",
      })
      expect(singleProtected).toEqual({
        id: "pi-single",
        name: "受保护单池",
        pools: [{ poolId: "dao", name: "永久道行池", aliases: ["道行池"], forbidDirectDrawdown: true }],
        forbidCrossPoolDrawdown: false,
        forbidConflation: false,
        authorizedTransferPhrases: ["宗主手谕"],
        activeChapters: [2, 10],
        severity: "P1",
      })

      const singleRestricted = normalizePoolIsolationRule({
        id: "pi-restricted",
        name: "受限用途单池",
        pools: [{ poolId: "escrow", name: "托管专户", restrictedPurposes: ["私用", "私用"] }],
      })
      expect(singleRestricted).toEqual({
        id: "pi-restricted",
        name: "受限用途单池",
        pools: [{ poolId: "escrow", name: "托管专户", restrictedPurposes: ["私用"] }],
      })
    })
  })

  describe("normalizeCurrencyFxTable", () => {
    it("拒绝非法输入与不足 2 种有效币种的表", () => {
      expect(normalizeCurrencyFxTable(null)).toBeNull()
      expect(normalizeCurrencyFxTable([])).toBeNull()
      expect(normalizeCurrencyFxTable({ id: "fx", name: "缺基准", currencies: [] })).toBeNull()
      expect(normalizeCurrencyFxTable({ id: "fx", name: "非数组", baseCurrency: "文", currencies: "bad" })).toBeNull()
      expect(
        normalizeCurrencyFxTable({
          id: "fx-bad-rates",
          name: "非法汇率",
          baseCurrency: "文",
          currencies: [
            null,
            { currency: "文", rateToBase: 1 },
            { currency: "银", rateToBase: 0 },
            { currency: "金", rateToBase: -5 },
            { currency: "玉", rateToBase: Number.POSITIVE_INFINITY },
            { rateToBase: 100 },
          ],
        }),
      ).toBeNull()
    })

    it("规范化浮动上下限与容差，并丢弃越界参数", () => {
      const normalized = normalizeCurrencyFxTable({
        id: "fx-valid",
        name: "浮动汇率表",
        baseCurrency: "铜钱",
        currencies: [
          { currency: "铜钱", aliases: ["文", "文"], rateToBase: 1, minRateToBase: 0, maxRateToBase: 0.5 },
          { currency: "银两", rateToBase: 1000, minRateToBase: 1200, maxRateToBase: 1100 },
          { currency: "金币", rateToBase: 33000, minRateToBase: 32000, maxRateToBase: 34000 },
        ],
        relativeTolerance: 0.02,
        absoluteTolerance: 1.5,
        activeChapters: [15, 8],
        severity: "P1",
      })
      expect(normalized).toEqual({
        id: "fx-valid",
        name: "浮动汇率表",
        baseCurrency: "铜钱",
        currencies: [
          { currency: "铜钱", aliases: ["文"], rateToBase: 1 },
          { currency: "银两", rateToBase: 1000, maxRateToBase: 1100 },
          { currency: "金币", rateToBase: 33000, minRateToBase: 32000, maxRateToBase: 34000 },
        ],
        relativeTolerance: 0.02,
        absoluteTolerance: 1.5,
        activeChapters: [8, 15],
        severity: "P1",
      })

      const outOfBoundTol = normalizeCurrencyFxTable({
        id: "fx-tol",
        name: "非法容差被忽略",
        baseCurrency: "铜钱",
        currencies: [
          { currency: "铜钱", rateToBase: 1 },
          { currency: "银两", rateToBase: 1000 },
        ],
        relativeTolerance: 1.5,
        absoluteTolerance: -1,
      })
      expect(outOfBoundTol).toEqual({
        id: "fx-tol",
        name: "非法容差被忽略",
        baseCurrency: "铜钱",
        currencies: [
          { currency: "铜钱", rateToBase: 1 },
          { currency: "银两", rateToBase: 1000 },
        ],
      })
    })
  })

  describe("LoadoutSlotRule 评估全分支覆盖", () => {
    it("覆盖换装（取而代之 / before->after / 仅 after / 换装附带卸装与装备分句 / 换装后仍超上限与防重报）", () => {
      const rule: LoadoutSlotRule = {
        id: "ls-swap",
        name: "换装容量规则",
        maxSlots: 1,
        trackedItems: ["青霜剑", "玄铁盾", "烈火印", "寒玉佩"],
      }

      // 1) 取而代之 + before->after + 附带空分句 + 同行另一分句卸装/装备
      const okLines = [
        "手持青霜剑迎战。",
        "他顿了一瞬，，以玄铁盾取而代之。",
        "将玄铁盾换成烈火印，收起青霜剑，",
        "改换寒玉佩，同时收起烈火印。",
      ]
      const okFindings = evaluateCommerceInvariants({
        chapterNumber: 10,
        lines: okLines,
        lineScopes: makeScopes(okLines),
        config: { loadoutSlotRules: [rule] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(okFindings).toEqual([])

      // 2) 换装后仍同时保留超过 maxSlots，并在同场景第二次仍超限时不再重复报；换到新场景后重新计数
      const badSwapLines = [
        "手持青霜剑迎战。",
        "将青霜剑换成玄铁盾，又祭出烈火印，同时挥舞寒玉佩。",
        "再次换上青霜剑与玄铁盾。",
        "换装场景切换后换上烈火印与寒玉佩。",
      ]
      const badSwapFindings = evaluateCommerceInvariants({
        chapterNumber: 10,
        lines: badSwapLines,
        lineScopes: makeScopes(badSwapLines, { 3: 1 }),
        config: { loadoutSlotRules: [rule] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(badSwapFindings).toHaveLength(2)
      expect(badSwapFindings.map((f) => f.lineNumber)).toEqual([2, 4])
      expect(badSwapFindings[0]!.message).toContain("换装后仍同时装配")
    })

    it("覆盖卸装同分句混用（先卸后装、先装后卸、否定分句、仅卸装后仍超上限不误触发 hadEquip 违例与超上限触发违例）", () => {
      const rule: LoadoutSlotRule = {
        id: "ls-unequip-edge",
        name: "卸装边界规则",
        maxSlots: 1,
        trackedItems: ["青霜剑", "玄铁盾", "烈火印"],
      }

      // 先卸后装（同一分句：收起青霜剑挥舞玄铁盾 -> 剩玄铁盾，合法）
      // 先装后卸（同一分句：催动烈火印又收起玄铁盾 -> 剩烈火印，合法）
      // 否定卸装分句（并未收起烈火印）+ 空分句
      const okLines = [
        "手持青霜剑。",
        "他深吸一口气，收起青霜剑挥舞玄铁盾，。",
        "催动烈火印收起玄铁盾。",
        "他并未收起烈火印。",
      ]
      expect(
        evaluateCommerceInvariants({
          chapterNumber: 5,
          lines: okLines,
          lineScopes: makeScopes(okLines),
          config: { loadoutSlotRules: [rule] },
          parseNumber: parseChineseOrArabicNumber,
        }),
      ).toEqual([])

      // 同行卸装一分句 + 另一分句又装备两件，超过 maxSlots -> 触发 pushSceneCapacityViolation
      const overAfterUnequipLines = [
        "手持青霜剑。",
        "收起青霜剑，挥舞玄铁盾与烈火印。",
        "再收起玄铁盾，只剩烈火印。",
      ]
      const overFindings = evaluateCommerceInvariants({
        chapterNumber: 5,
        lines: overAfterUnequipLines,
        lineScopes: makeScopes(overAfterUnequipLines),
        config: { loadoutSlotRules: [rule] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(overFindings).toHaveLength(1)
      expect(overFindings[0]!.lineNumber).toBe(2)

      // 场景已有 3 件（跨行同时叠加），后续仅卸装 1 件（hadEquip=false）仍超上限 -> 命中 handleSwapOrUnequipLine 末尾不重复报分支
      const stillOverNoEquip = [
        "手持青霜剑。",
        "同时催动玄铁盾。",
        "同时祭出烈火印。",
        "收起青霜剑。",
      ]
      const stillOverFindings = evaluateCommerceInvariants({
        chapterNumber: 5,
        lines: stillOverNoEquip,
        lineScopes: [],
        config: { loadoutSlotRules: [rule] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(stillOverFindings).toHaveLength(1)
      expect(stillOverFindings[0]!.lineNumber).toBe(2)
    })

    it("覆盖角色作用域过滤（characterAliases 命中 / 无关角色跳过 / 非动作行与否定行跳过 / 非 trackedItems 回退 knownItems）", () => {
      const rule: LoadoutSlotRule = {
        id: "ls-char",
        name: "别名角色规则",
        character: "林渊",
        characterAliases: ["林师兄"],
        maxSlots: 1,
        exclusiveGroups: [["玄铁重剑", "裂天巨斧"]],
        slots: [
          {
            slotId: "三号孔",
            aliases: ["3号孔"],
            allowedItems: ["三号印"],
            forbiddenItems: ["五号印"],
            maxItems: 1,
          },
          {
            slotId: "默认槽",
            allowedItems: ["三号印"],
          },
        ],
        severity: "P1",
      }

      const lines = [
        "路人甲手持玄铁重剑。", // 无关角色且 activeInScene 为空 -> 跳过
        "林师兄只是看了一眼玄铁重剑。", // 非动作行 -> 跳过
        "林师兄并未手持玄铁重剑与裂天巨斧。", // 否定 -> 跳过
        "林师兄收起玄铁重剑并挥舞裂天巨斧。", // 互斥组含卸装词且无同时词 -> 互斥豁免
        "林师兄将玄铁重剑与裂天巨斧同时收起并挥舞。", // 互斥组含同时词 -> 检出互斥 + 容量
        "林师兄不可将五号印嵌入3号孔。", // 槽位否定 -> 跳过
        "林师兄看着3号孔里的三号印。", // 无槽位装入动词 -> 跳过
        "林师兄把玄铁重剑装入3号孔。", // 不在 allowedItems 且不在 forbiddenItems -> disallowedItem
        "林师兄在三号孔卸下三号印换上并嵌入五号印。", // 槽位换装（禁装仍报，但独占槽位超数因换装豁免）
        "林师兄同时将三号印和玄铁重剑塞入三号孔。", // 同时塞入超过 maxItems=1 -> 报 disallowedItem + 独占槽位
        "林师兄将三号印装入默认槽。", // 默认 maxItems=1 且无 forbiddenItems -> 合法
      ]
      const findings = evaluateCommerceInvariants({
        chapterNumber: 12,
        lines,
        lineScopes: makeScopes(lines),
        config: { loadoutSlotRules: [rule] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(findings.every((f) => f.severity === "P1")).toBe(true)
      expect(findings.some((f) => f.lineNumber === 5 && f.evidence?.includes("exclusiveGroup"))).toBe(true)
      expect(findings.some((f) => f.lineNumber === 8 && f.evidence?.includes("disallowedItem=玄铁重剑"))).toBe(true)
      expect(findings.some((f) => f.lineNumber === 9 && f.evidence?.includes("forbiddenItem=五号印"))).toBe(true)
      expect(findings.some((f) => f.lineNumber === 9 && f.message.includes("独占槽位"))).toBe(false)
      expect(findings.some((f) => f.lineNumber === 10 && f.message.includes("独占槽位"))).toBe(true)
    })

    it("覆盖 ResourceLedger 携带状态全部遗留推断与边界（consumed/loaned/stowed/unknown、无角色过滤、trackedItems 过滤、永久销毁不可取回）", () => {
      const ledger: ResourceLedgerStore = {
        entries: [
          {
            item: "",
            currentHolder: "林渊",
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "火雷珠",
            aliases: ["赤雷珠"],
            currentHolder: "林渊（已消耗）",
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "青玉笛",
            currentHolder: "林渊(已借出)",
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "黑金甲",
            currentHolder: "林渊（寄存在客栈）",
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "普通铁剑",
            currentHolder: "",
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "无主之物",
            currentHolder: undefined as unknown as string,
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "未追踪法宝",
            currentHolder: "林渊",
            itemState: "stowed",
            acquiredChapter: 1,
            transferHistory: [],
          },
          {
            item: "他人物品",
            currentHolder: "张三",
            itemState: "stowed",
            acquiredChapter: 1,
            transferHistory: [],
          },
        ],
        lastUpdated: "2026-12-30T00:00:00.000Z",
      }

      const lines = [
        "他假装取回赤雷珠，紧接着掷出赤雷珠。", // consumed 永久消失，即使有“取回”仍违例
        "他想起青玉笛的花纹。", // 非主动使用提及 -> 跳过
        "他又祭出青玉笛吹奏。", // loaned 违例
        "他从客栈取回青玉笛。", // 取回 loaned
        "随后他再次催动青玉笛。", // 已取回 -> 放行
        "他身披装备黑金甲迎战。", // stowed 违例
        "他挥舞普通铁剑与未追踪法宝，还举起他人物品。", // 普通无状态/未追踪/他人物品 -> 均不报
      ]

      // 1) 带 trackedItems 与 characterAliases
      const scopedFindings = evaluateCommerceInvariants({
        chapterNumber: 15,
        lines,
        lineScopes: makeScopes(lines),
        config: {
          loadoutSlotRules: [
            {
              id: "ls-ledger-scoped",
              name: "账本状态核验",
              character: "林渊",
              trackedItems: ["赤雷珠", "青玉笛", "黑金甲", "普通铁剑", "他人物品"],
              enforceCarriedState: true,
            },
            {
              id: "ls-ledger-off",
              name: "关闭账本校验",
              maxSlots: 9,
              enforceCarriedState: false,
            },
          ],
        },
        resourceLedger: ledger,
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(scopedFindings.map((f) => f.lineNumber)).toEqual([1, 3, 6])
      expect(scopedFindings[0]!.evidence).toContain("itemState=consumed")
      expect(scopedFindings[1]!.evidence).toContain("itemState=loaned")
      expect(scopedFindings[2]!.evidence).toContain("itemState=stowed")

      // 2) 无 character 限制（entryMatchesRuleOwner 直接返回 true）且空 ledger 跳过
      const globalFindings = evaluateCommerceInvariants({
        chapterNumber: 15,
        lines: ["他举起他人物品。"],
        lineScopes: makeScopes(["他举起他人物品。"]),
        config: {
          loadoutSlotRules: [{ id: "ls-global", name: "全局账本", enforceCarriedState: true }],
        },
        resourceLedger: ledger,
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(globalFindings).toHaveLength(1)
      expect(globalFindings[0]!.evidence).toContain("item=他人物品")

      const emptyLedgerFindings = evaluateCommerceInvariants({
        chapterNumber: 15,
        lines: ["他举起他人物品。"],
        lineScopes: makeScopes(["他举起他人物品。"]),
        config: {
          loadoutSlotRules: [{ id: "ls-empty", name: "空账本", enforceCarriedState: true }],
        },
        resourceLedger: { entries: [], lastUpdated: "" },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(emptyLedgerFindings).toEqual([])
    })
  })

  describe("PoolIsolationRule 评估边界与跨行授权", () => {
    it("支持相邻前一行授权豁免、跨场景不豁免、默认授权短语、关闭开关与 P1 严重度", () => {
      const rule: PoolIsolationRule = {
        id: "pi-edge",
        name: "公私双池边界",
        pools: [
          { poolId: "personal", name: "个人私账", aliases: ["私账"] },
          { poolId: "sect", name: "宗门公库", aliases: ["公库"], restrictedPurposes: ["赌博"] },
        ],
        severity: "P1",
      }

      const lines = [
        "财务处出具了经审批划转的公文。", // 默认授权短语（与下一行同场景且 paraIndex 差 1）
        "账房据此从公库拨付三百两转入个人私账。", // 被前一行授权豁免
        "次日财务处出具了经审批划转的公文。", // 场景 0
        "他在新场景径直从公库支取三百两补填私账。", // 场景 1，跨场景不豁免 -> 报 P1
        "两本账册分别写着公库和私账的余额。", // 普通叙述无支取无混称 -> 不报
        "他把公库动用于买书，未触及受限用途。", // 单池且未命中 restrictedPurposes -> 不报
      ]
      const findings = evaluateCommerceInvariants({
        chapterNumber: 20,
        lines,
        lineScopes: [
          { sceneIndex: 0, paraIndex: 1 },
          { sceneIndex: 0, paraIndex: 2 },
          { sceneIndex: 0, paraIndex: 3 },
          { sceneIndex: 1, paraIndex: 4 },
          { sceneIndex: 1, paraIndex: 5 },
          { sceneIndex: 1, paraIndex: 6 },
        ],
        config: { poolIsolationRules: [rule] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(findings).toHaveLength(1)
      expect(findings[0]!.lineNumber).toBe(4)
      expect(findings[0]!.severity).toBe("P1")

      // forbidCrossPoolDrawdown=false 与 forbidConflation=false 时双池支取与混称均放行
      const disabledRule: PoolIsolationRule = {
        id: "pi-disabled",
        name: "关闭跨池与混称",
        pools: [
          { poolId: "a", name: "甲池" },
          { poolId: "b", name: "乙池" },
        ],
        forbidCrossPoolDrawdown: false,
        forbidConflation: false,
      }
      const disabledLines = [
        "从甲池挪用资金补填乙池，并把甲池等同于乙池。",
      ]
      expect(
        evaluateCommerceInvariants({
          chapterNumber: 20,
          lines: disabledLines,
          lineScopes: makeScopes(disabledLines),
          config: { poolIsolationRules: [disabledRule] },
          parseNumber: parseChineseOrArabicNumber,
        }),
      ).toEqual([])
    })
  })

  describe("CurrencyFxTable 评估边界与 activeChapters 门控", () => {
    it("覆盖同币种跳过、超长间隔/标点分隔跳过、非法/非正数跳过、小数格式化与重复别名去重", () => {
      const table: CurrencyFxTable = {
        id: "fx-edge",
        name: "小数与边界汇率表",
        baseCurrency: "铜钱",
        currencies: [
          { currency: "铜钱", aliases: ["文", "文"], rateToBase: 1 },
          { currency: "银两", aliases: ["银子", "文"], rateToBase: 3 }, // "文" 已被铜钱占用，去重
          { currency: "灵玉", rateToBase: 10, minRateToBase: 8, maxRateToBase: 12 },
        ],
        severity: "P1",
      }

      const lines = [
        "3 铜钱等于 5 铜钱。", // 同币种 -> 跳过
        "0 铜钱折合 5 两银子。", // 数值 <= 0 -> 跳过
        "10 铜钱。然后折合 5 两银子。", // 间隔含句号 -> 跳过
        "10 铜钱，这里插入了非常长非常长超过二十四个汉字的说明文字后再折合 5 两银子。", // gap > 24 -> 跳过
        "10 铜钱折合 9 两银子。", // 10/3 = 3.3333 非整数 -> 检出并走小数格式化
        "1 灵玉折合 20 两银子。", // 浮动区间 8/3~12/3 -> 2.6667~4
      ]
      const findings = evaluateCommerceInvariants({
        chapterNumber: 30,
        lines,
        lineScopes: makeScopes(lines),
        config: { currencyFxTables: [table] },
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(findings).toHaveLength(2)
      expect(findings[0]!.lineNumber).toBe(5)
      expect(findings[0]!.severity).toBe("P1")
      expect(findings[0]!.evidence).toContain("expected=3.3333银两")
      expect(findings[1]!.lineNumber).toBe(6)
      expect(findings[1]!.evidence).toContain("expected=2.6667~4银两")
    })

    it("三类规则均严格遵守 activeChapters（含倒序区间与 chapterNumber 缺省跳过）", () => {
      const config = {
        loadoutSlotRules: [
          {
            id: "ls-ch",
            name: "区间槽位",
            maxSlots: 1,
            trackedItems: ["青霜剑", "玄铁盾"],
            activeChapters: [20, 10] as [number, number],
          },
        ],
        poolIsolationRules: [
          {
            id: "pi-ch",
            name: "区间双池",
            pools: [
              { poolId: "a", name: "私账" },
              { poolId: "b", name: "公库" },
            ],
            activeChapters: [10, 20] as [number, number],
          },
        ],
        currencyFxTables: [
          {
            id: "fx-ch",
            name: "区间汇率",
            baseCurrency: "铜钱",
            currencies: [
              { currency: "铜钱", rateToBase: 1 },
              { currency: "银两", rateToBase: 1000 },
            ],
            activeChapters: [10, 20] as [number, number],
          },
        ],
      }

      const violatingLines = [
        "他同时手持青霜剑与玄铁盾。",
        "他从公库支取银子补填私账。",
        "他把 1 两银两折算成 500 铜钱。",
      ]

      // 缺省 chapterNumber -> 全部跳过
      expect(
        evaluateCommerceInvariants({
          lines: violatingLines,
          lineScopes: makeScopes(violatingLines),
          config,
          parseNumber: parseChineseOrArabicNumber,
        }),
      ).toEqual([])

      // 区间外 chapterNumber=5 -> 全部跳过
      expect(
        evaluateCommerceInvariants({
          chapterNumber: 5,
          lines: violatingLines,
          lineScopes: makeScopes(violatingLines),
          config,
          parseNumber: parseChineseOrArabicNumber,
        }),
      ).toEqual([])

      // 区间内 chapterNumber=15 -> 全部检出（含倒序区间 [20, 10]）
      const activeFindings = evaluateCommerceInvariants({
        chapterNumber: 15,
        lines: violatingLines,
        lineScopes: makeScopes(violatingLines),
        config,
        parseNumber: parseChineseOrArabicNumber,
      })
      expect(activeFindings.map((f) => f.kind)).toEqual(["loadout_slot", "pool_isolation", "currency_fx"])
    })
  })
})
