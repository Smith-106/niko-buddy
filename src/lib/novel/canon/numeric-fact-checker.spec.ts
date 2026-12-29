import { describe, expect, it } from "vitest"
import {
  extractNumericFacts,
  extractResourceFlowEvents,
  reconcileResourceFlowEvents,
  runNumericFactCheck,
  checkOrdinalMonotonicity,
  checkPowerSystemProgression,
} from "./numeric-fact-checker"
import type { WorldPowerSystemSpec } from "../planning/world-blueprint"

describe("numeric-fact-checker (55 号设计 W2-5 / B-01)", () => {
  it("基数类: 同 subject 同单位不同值 → candidate_conflict (warn-only)", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角有 3 个随从。" },
      { chapter: 2, text: "主角有 5 个随从。" },
    ], ["主角"])
    const conflict = findings.find((f) => f.verdict === "candidate_conflict")
    expect(conflict).toBeDefined()
    expect(conflict!.ref).toBe("numeric:主角")
    expect(conflict!.severity).toBe("warning")
    expect(conflict!.evidence).toContain("values=3,5")
  })

  it("单位归一化: 1 公里 vs 1000 米 → 同值不报 (量纲换算)", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "他跑了 1 公里。" },
      { chapter: 2, text: "他跑了 1000 米。" },
    ], ["他"])
    expect(findings.filter((f) => f.verdict === "candidate_conflict")).toHaveLength(0)
  })

  it("不同 subject 同值 → 不报 (分组按 subject)", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角有 3 个随从。" },
      { chapter: 2, text: "配角有 5 个随从。" },
    ], ["主角", "配角"])
    expect(findings.filter((f) => f.verdict === "candidate_conflict")).toHaveLength(0)
  })

  it("序数类: 境界回退 → candidate_conflict; 递增 → 不报", () => {
    const facts = [
      ...extractNumericFacts("主角突破到练气三层。", 1, ["主角"]),
      ...extractNumericFacts("主角突破到练气五层。", 2, ["主角"]),
      ...extractNumericFacts("主角跌落回练气二层。", 3, ["主角"]),
    ]
    const findings = checkOrdinalMonotonicity(facts)
    const conflict = findings.find((f) => f.verdict === "candidate_conflict")
    expect(conflict).toBeDefined()
    expect(conflict!.message).toContain("回退")
    expect(conflict!.chapter).toBe(3)
  })

  it("无矛盾 → 空 findings (零误报)", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角有 3 个随从。" },
      { chapter: 2, text: "主角有 3 个随从。" },
    ], ["主角"])
    expect(findings).toHaveLength(0)
  })

  it("空输入 → 空 findings", () => {
    expect(runNumericFactCheck([])).toHaveLength(0)
    expect(extractNumericFacts("", 1)).toHaveLength(0)
  })
})

describe("W1 补强：中文数字多字序数解析与单调性", () => {
  it("十二层→二十层递增：ordinal 不报 conflict", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角突破到练气十二层。" },
      { chapter: 3, text: "主角已是练气二十层修为。" },
    ], ["主角"])
    expect(findings.filter((f) => f.verdict === "candidate_conflict")).toHaveLength(0)
  })

  it("二十层→十二层回退：ordinal candidate_conflict（warn-only）", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角已是练气二十层修为。" },
      { chapter: 3, text: "主角跌回练气十二层。" },
    ], ["主角"])
    const conflict = findings.find((f) => f.verdict === "candidate_conflict")
    expect(conflict).toBeDefined()
    expect(conflict!.ref).toBe("numeric:主角")
    expect(conflict!.severity).toBe("warning")
    expect(conflict!.chapter).toBe(3)
    expect(conflict!.evidence).toContain("ch1=二十")
    expect(conflict!.evidence).toContain("ch3=十二")
  })

  it("extractNumericFacts 中文数字序数抽取（kind=ordinal，不做量纲换算）", () => {
    const facts = extractNumericFacts("主角跌回练气十二层。", 3, ["主角"])
    const ord = facts.find((f) => f.kind === "ordinal")
    expect(ord).toBeDefined()
    expect(ord!.subject).toBe("主角")
    expect(ord!.unit).toBe("层")
    expect(ord!.rawValue).toBe("十二")
    expect(ord!.normalizedValue).toBe(12)
  })

  it("十百千位组合解析：三百二十五层 = 325", () => {
    const facts = extractNumericFacts("主角登上三百二十五层。", 1, ["主角"])
    const ord = facts.find((f) => f.kind === "ordinal")
    expect(ord).toBeDefined()
    expect(ord!.normalizedValue).toBe(325)
  })

  it("checkOrdinalMonotonicity 非序数事实直接忽略", () => {
    expect(checkOrdinalMonotonicity([
      { chapter: 1, subject: "主角", kind: "count", unit: "个", rawValue: "3", normalizedValue: 3 },
      { chapter: 2, subject: "主角", kind: "count", unit: "个", rawValue: "5", normalizedValue: 5 },
    ])).toEqual([])
  })
})

describe("MOD-02 盘点句硬锚点与动作增减算术对账", () => {
  it("区分动作消耗与盘点句：消耗 1 发 + 剩余 119 发不误报矛盾", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角清点弹匣，剩余 120 发子弹。" },
      { chapter: 2, text: "主角射出 1 发子弹。他低头检查，剩余 119 发子弹。" },
    ], ["主角"])
    expect(findings).toHaveLength(0)
  })

  it("真实算术不平账：120 - 1 != 100 时真捕获 candidate_conflict", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角清点弹匣，剩余 120 发子弹。" },
      { chapter: 2, text: "主角射出 1 发子弹。随后清点弹匣，剩余 100 发子弹。" },
    ], ["主角"])
    expect(findings).toHaveLength(1)
    expect(findings[0]?.verdict).toBe("candidate_conflict")
    expect(findings[0]?.message).toContain("算术不平账")
    expect(findings[0]?.evidence).toContain("expected=119")
    expect(findings[0]?.evidence).toContain("actual=100")
  })

  it("挥出一剑与消耗三枚灵石/收入十两银子正确分类", () => {
    const events = extractResourceFlowEvents(
      "主角挥出一剑，又消耗三枚灵石，随后收入十两银子，清点剩余七枚灵石。",
      1,
      ["主角"],
    )
    expect(events.some((e) => e.kind === "loss" && e.delta === -3 && e.unit === "枚")).toBe(true)
    expect(events.some((e) => e.kind === "gain" && e.delta === 10 && e.unit === "两")).toBe(true)
    expect(events.some((e) => e.kind === "stock" && e.amount === 7 && e.unit === "枚")).toBe(true)
    expect(events.some((e) => e.unit === "剑")).toBe(false)
  })
})

describe("Wave P0: powerSystems 境界阶梯防倒退与越阶能力检测", () => {
  const xianxia: WorldPowerSystemSpec = {
    id: "ps-xianxia",
    name: "炼气修仙",
    direction: "ascending",
    ranks: [
      { id: "r1", name: "炼气", order: 1, subLevels: 9, forbidAbilityTerms: ["御剑飞行"] },
      { id: "r2", name: "筑基", order: 2, subLevels: 3 },
      { id: "r3", name: "金丹", order: 3 },
    ],
    allowRegressionPhrases: ["境界跌落", "自废修为"],
  }
  const seqSystem: WorldPowerSystemSpec = {
    id: "ps-seq",
    name: "非凡序列",
    direction: "descending",
    ranks: [
      { id: "s9", name: "序列九", order: 9 },
      { id: "s8", name: "序列八", order: 8 },
      { id: "s7", name: "序列七", order: 7 },
    ],
  }

  it("炼气九层 → 筑基一层正常大境界晋升，彻底消除通用序数 P0 误报", () => {
    const findings = runNumericFactCheck(
      [
        { chapter: 1, text: "林渊已是炼气九层巅峰。" },
        { chapter: 2, text: "林渊破境踏入筑基一层。" },
      ],
      ["林渊"],
      { powerSystems: [xianxia] },
    )
    expect(findings.filter((f) => f.verdict === "candidate_conflict")).toEqual([])
  })

  it("筑基一层 → 炼气三层真实回退捕获 conflict，命中 allowRegressionPhrases 时豁免；低阶使用 forbidAbilityTerms 报 conflict", () => {
    const regress = checkPowerSystemProgression(
      [
        { chapter: 1, text: "林渊稳固了筑基一层境界。" },
        { chapter: 3, text: "林渊此刻仍是炼气三层修为。" },
      ],
      ["林渊"],
      [xianxia],
    )
    expect(regress.findings.some((f) => f.verdict === "candidate_conflict" && f.chapter === 3 && f.message.includes("回退"))).toBe(true)

    const excused = checkPowerSystemProgression(
      [
        { chapter: 1, text: "林渊稳固了筑基一层境界。" },
        { chapter: 3, text: "林渊重伤后境界跌落，退回炼气三层。" },
      ],
      ["林渊"],
      [xianxia],
    )
    expect(excused.findings.filter((f) => f.message.includes("回退"))).toEqual([])

    const forbid = checkPowerSystemProgression(
      [{ chapter: 1, text: "林渊不过炼气三层，却直接御剑飞行横跨百里。" }],
      ["林渊"],
      [xianxia],
    )
    expect(forbid.findings.some((f) => f.message.includes("御剑飞行"))).toBe(true)
  })

  it("descending 体系（序列九 → 序列七）正常晋升不误报，反向（序列七 → 序列九）捕获回退", () => {
    const ok = checkPowerSystemProgression(
      [
        { chapter: 1, text: "克莱恩晋升为序列九。" },
        { chapter: 4, text: "克莱恩已消化魔药成为序列七。" },
      ],
      ["克莱恩"],
      [seqSystem],
    )
    expect(ok.findings).toEqual([])

    const bad = checkPowerSystemProgression(
      [
        { chapter: 1, text: "克莱恩已是序列七魔术师。" },
        { chapter: 5, text: "克莱恩却又变回序列九占卜家。" },
      ],
      ["克莱恩"],
      [seqSystem],
    )
    expect(bad.findings.some((f) => f.chapter === 5 && f.message.includes("回退"))).toBe(true)
  })

  it("Review fix HIGH-04/HIGH-01: 支持「炼气期九层→筑基期一层」去误报、同句最近主语绑定与跨章越阶禁词沿袭", () => {
    // 1. 「期/境/阶」后缀：炼气期九层 → 筑基期一层 0 误报
    const periodProgress = runNumericFactCheck(
      [
        { chapter: 1, text: "林渊已是炼气期九层巅峰。" },
        { chapter: 2, text: "林渊破境踏入筑基期一层。" },
      ],
      ["林渊"],
      { powerSystems: [xianxia] },
    )
    expect(periodProgress.filter((f) => f.verdict === "candidate_conflict")).toEqual([])

    // 2. 跨句不误绑：王强的炼气三层不得绑给前句的林渊
    const crossSentence = checkPowerSystemProgression(
      [
        { chapter: 1, text: "林渊已至筑基一层。" },
        { chapter: 2, text: "林渊望向王强。王强不过炼气三层。" },
      ],
      ["林渊", "王强"],
      [xianxia],
    )
    expect(crossSentence.findings.filter((f) => f.message.includes("回退"))).toEqual([])

    // 3. 跨章沿袭：第 1 章明确林渊炼气三层，第 2 章未复述境界名直接御剑飞行 → 仍检出越阶禁词
    const carryForward = checkPowerSystemProgression(
      [
        { chapter: 1, text: "林渊不过炼气三层。" },
        { chapter: 2, text: "林渊当场御剑飞行，掠过城头。" },
      ],
      ["林渊"],
      [xianxia],
    )
    expect(carryForward.findings.some((f) => f.chapter === 2 && f.message.includes("御剑飞行"))).toBe(true)
  })
})

describe("BUG-17 回归：非修仙日常物理量词与跨单位/未知主语防误报", () => {
  it("过滤日常物理量词与气象/台阶等级（九十七级铁梯、风向六级、三层铁壳船、一层薄绿的海藻、油纸裹了三层）零误报", () => {
    const findings = runNumericFactCheck(
      [
        {
          chapter: 1,
          text: "陈屿手心里出了一层汗，记下风向东北偏北，六级。他顺着九十七级铁梯上了灯室，远处海面蒙着一层薄雾。",
        },
        {
          chapter: 2,
          text: "他踩稳第一级往下走，礁面上糊了一层薄绿的海藻。三层铁壳船锈成暗红，他拆开油纸裹了三层的黄铜筒。",
        },
      ],
      [],
    )
    expect(findings.filter((f) => f.message.includes("序数类只允许递增"))).toEqual([])
  })

  it("不同序数单位（级 vs 层）与未归属主语（未知）不交叉误判回退", () => {
    const findings = checkOrdinalMonotonicity([
      { chapter: 1, subject: "未知", kind: "ordinal", unit: "层", rawValue: "三", normalizedValue: 3 },
      { chapter: 2, subject: "未知", kind: "ordinal", unit: "层", rawValue: "一", normalizedValue: 1 },
      { chapter: 1, subject: "陈屿", kind: "ordinal", unit: "级", rawValue: "十", normalizedValue: 10 },
      { chapter: 2, subject: "陈屿", kind: "ordinal", unit: "层", rawValue: "三", normalizedValue: 3 },
    ])
    expect(findings).toEqual([])
  })
})

describe("Issue #152 回归：中文数字算术、首条盘点锚点与裸单位隔离", () => {
  it("中文复合倍乘与口语省略在资源流事件中精确解析", () => {
    const events = extractResourceFlowEvents(
      [
        "林澈收入二十万两银子。",
        "林澈消耗一百万枚灵石。",
        "林澈收入一千万两银子。",
        "林澈收入三千五百万两银子。",
        "林澈收入一亿二千万两银子。",
        "林澈消耗二百五枚灵石。",
        "林澈收入三千二枚灵石。",
        "林澈收入一万五枚灵石。",
      ].join(""),
      1,
      ["林澈"],
    )
    expect(events.map((e) => e.amount)).toEqual([
      200_000,
      1_000_000,
      10_000_000,
      35_000_000,
      120_000_000,
      250,
      3200,
      15_000,
    ])
  })

  it("首条盘点锚点直接采用 ev.amount（不双重加减此前 pendingDelta）", () => {
    const balanced = runNumericFactCheck(
      [
        { chapter: 1, text: "主角消耗 10 枚灵石，随后盘点剩余 90 枚灵石。" },
        { chapter: 2, text: "主角消耗 10 枚灵石，盘点剩余 80 枚灵石。" },
      ],
      ["主角"],
    )
    expect(balanced).toEqual([])

    const unbalanced = runNumericFactCheck(
      [
        { chapter: 1, text: "主角消耗 10 枚灵石，随后盘点剩余 90 枚灵石。" },
        { chapter: 2, text: "主角消耗 10 枚灵石，盘点剩余 70 枚灵石。" },
      ],
      ["主角"],
    )
    expect(unbalanced).toHaveLength(1)
    expect(unbalanced[0]?.evidence).toContain("expected=80")
    expect(unbalanced[0]?.evidence).toContain("actual=70")
  })

  it("裸单位仅在无显式品类名时使用，绝不与唯一显式品类强并（常香 vs 裸两）", () => {
    const events = [
      ...extractResourceFlowEvents("主角消耗三两常香，又盘点剩余三千两。", 1, ["主角"]),
      ...extractResourceFlowEvents("主角消耗五百两，盘点剩余二千五百两。", 2, ["主角"]),
    ]
    const report = reconcileResourceFlowEvents(events)
    expect(report.discrepancies).toEqual([])
    expect(report.checkedPairs).toBe(1)
    expect(report.balancedPairs).toBe(1)

    // 显式品类自身不平账仍可准确检出，不受裸单位干扰
    const badEvents = [
      ...extractResourceFlowEvents("主角盘点剩余十两常香，又盘点剩余三千两。", 1, ["主角"]),
      ...extractResourceFlowEvents("主角消耗三两常香，盘点剩余五两常香。", 2, ["主角"]),
    ]
    const badReport = reconcileResourceFlowEvents(badEvents)
    expect(badReport.discrepancies).toHaveLength(1)
    expect(badReport.discrepancies[0]?.resource).toBe("常香")
    expect(badReport.discrepancies[0]?.expectedBalance).toBe(7)
    expect(badReport.discrepancies[0]?.actualStock).toBe(5)
  })

  it("#160.6: 阿中混合量级（10万两 / 3.5万颗 / 2亿文）精确解析参与资源流算术对账", () => {
    const events = extractResourceFlowEvents(
      "林澈盘点剩余10万两银子，又消耗3.5万颗灵石，随后收入2.5万两银子。",
      1,
      ["林澈"],
    )
    expect(events.map((e) => ({ kind: e.kind, amount: e.amount, unit: e.unit }))).toEqual([
      { kind: "stock", amount: 100_000, unit: "两" },
      { kind: "loss", amount: 35_000, unit: "颗" },
      { kind: "gain", amount: 25_000, unit: "两" },
    ])

    const balanced = runNumericFactCheck(
      [
        { chapter: 1, text: "林澈盘点剩余10万两银子。" },
        { chapter: 2, text: "林澈花费3.5万两银子，盘点剩余6.5万两银子。" },
      ],
      ["林澈"],
    )
    expect(balanced).toEqual([])

    const unbalanced = runNumericFactCheck(
      [
        { chapter: 1, text: "林澈盘点剩余10万两银子。" },
        { chapter: 2, text: "林澈花费3.5万两银子，盘点剩余5万两银子。" },
      ],
      ["林澈"],
    )
    expect(unbalanced).toHaveLength(1)
    expect(unbalanced[0]?.evidence).toContain("expected=65000")
    expect(unbalanced[0]?.evidence).toContain("actual=50000")
  })
})
