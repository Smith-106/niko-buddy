import { describe, expect, it } from "vitest"
import { RESERVED_CANON_RULES_CHARS } from "@/lib/context-budget"
import { estimateTokens } from "@/lib/token-estimator"
import {
  PROTECTED_COMPACT_FIELDS,
  createCompactBreaker,
  recordCompactFailure,
  type BudgetExceededRecord,
} from "./context-compact"
import { trimContextPack, contextPackToPrompt } from "./context-engine"
import type { ContextPack } from "./context-engine"
import { PROTECTED_TRIM_FIELDS } from "./context-engine-gaps"

function estimatePromptTokensLocal(text: string): number {
  return estimateTokens(text)
}

// R4 共识（deepseek+qwen 命中 context-engine.ts:2816）：
// 原实现把 dropped 又拼回数组（`[value[0], ...dropped]`），"数组截断"是空操作，
// 但 total 已经扣减 ⇒ 预算账目与实际内容分离，pack 仍超限。
// 断言为"实际内容真的被截断"，而不是只看 removed 记账。
function packWithArray(entries: number): ContextPack {
  const big = Array.from({ length: entries }, (_, i) => ({
    name: `角色${i}`,
    traits: `气质描述${i}`.repeat(60),
  }))
  return {
    recentChapterContents: [],
    recentSummaries: [],
    characterAuras: big,
    otherFields: `x`.repeat(50_000),
  } as unknown as ContextPack
}

describe("trimContextPack — 数组截断必须是真截断（R4 回归）", () => {
  it("超预算时数组字段实际只保留首元素且 removed[].chars 使用 JSON 字符差值", () => {
    const pack = packWithArray(20)
    const beforeArr = (pack as unknown as { characterAuras: unknown[] }).characterAuras
    const before = beforeArr.length
    expect(before).toBe(20)
    const expectedRemovedChars =
      JSON.stringify(beforeArr).length - JSON.stringify([beforeArr[0]]).length

    const out = trimContextPack(pack, 5_000)
    const after = (out.pack as unknown as { characterAuras: unknown[] }).characterAuras.length

    // 真截断：只剩首元素；记账也要以实际移除字符数为准
    expect(after).toBe(1)
    const entry = out.removed.find((f) => f.kind === "array-truncate")
    expect(entry).toBeDefined()
    expect(entry?.chars).toBe(expectedRemovedChars)
    expect(entry?.chars).toBeGreaterThan(19)
    // 记账与实际必须一致：trimmedChars 不应小于被抽走的字符量
    expect(out.trimmedChars).toBeGreaterThan(0)
  })

  it("未超预算时不得改动任何字段", () => {
    const pack = packWithArray(3)
    const out = trimContextPack(pack, 10_000_000)
    expect((out.pack as unknown as { characterAuras: unknown[] }).characterAuras.length).toBe(3)
    expect(out.removed).toHaveLength(0)
  })

  it("recentChapterContents 与 recentSummaries 超预算截断后保留最新尾元素，同时 characterAuras 仍保留首元素", () => {
    const ch1 = `第一章旧文:${"甲".repeat(900)}`
    const ch2 = `第二章中段:${"乙".repeat(900)}`
    const ch3 = `第三章最新:${"丙".repeat(900)}`
    const sum1 = `摘要一:${"一".repeat(450)}`
    const sum2 = `摘要二:${"二".repeat(450)}`
    const sum3 = `摘要三:${"三".repeat(450)}`
    const auras = [
      { name: "角色A", traits: "首条气质".repeat(120) },
      { name: "角色B", traits: "次条气质".repeat(120) },
      { name: "角色C", traits: "末条气质".repeat(120) },
    ]
    const pack = {
      recentChapterContents: [ch1, ch2, ch3],
      recentSummaries: [sum1, sum2, sum3],
      characterAuras: auras,
    } as unknown as ContextPack

    const expectedAfterPass1Len = JSON.stringify({
      recentChapterContents: [ch3],
      recentSummaries: [sum3],
      characterAuras: [auras[0]],
    }).length
    const out = trimContextPack(pack, expectedAfterPass1Len + 50)

    expect(out.pack.recentChapterContents).toEqual([ch3])
    expect(out.pack.recentSummaries).toEqual([sum3])
    expect((out.pack as unknown as { characterAuras: unknown[] }).characterAuras).toEqual([auras[0]])
  })
})

// R4 共识（deepseek+glm 命中 context-engine.ts:2696）：
// 裁剪目标原先固定 `tokenBudget * 4` 字符，与估算口径自相矛盾：中文正文裁完仍远超预算。
// 断言改为「裁后按统一 token-estimator 重新估值不超预算」，而不是只看裁剪动作是否发生。

function packWithText(text: string): ContextPack {
  return {
    recentChapterContents: [],
    recentSummaries: [],
    characterStates: text,
  } as unknown as ContextPack
}

describe("contextPackToPrompt — CJK 预算裁剪口径必须与估算器一致（R4 回归）", () => {
  it("中文正文：裁后估算 token 不再超预算（旧 ×4 口径下会超一倍）", () => {
    const budget = 100
    const text = "状".repeat(1000)
    const pack = packWithText(text)
    const trimmed = contextPackToPrompt(pack, budget)
    expect(trimmed).toContain("已按Token预算截断")
    // 严格遵守 CJK 加权预算（含中文头与截断标记）
    expect(trimmed.length).toBeLessThanOrEqual(200)
    expect(estimateTokens(trimmed)).toBeLessThanOrEqual(budget)
    expect(estimateTokens(trimmed)).toBeLessThan(estimateTokens(contextPackToPrompt(pack)) / 3)
  })

  it("以 ASCII 为主时口径不退化（仍接近 4 字符/token）", () => {
    const budget = 100
    const pack = packWithText("H".repeat(3000) + "T".repeat(3000))
    const trimmed = contextPackToPrompt(pack, budget)
    expect(trimmed).toContain("已按Token预算截断")
    // ASCII 为主 ⇒ 扣除中文头/标记 token 后剩余预算按 ~4 字符/token 分配，明显高于纯 CJK 的 ~1.5 字符/token
    expect(trimmed.length).toBeGreaterThan(280)
    expect(estimateTokens(trimmed)).toBeLessThanOrEqual(budget)
  })
})

// §GAP-103(f): trimContextPack 须 honor excludeOutline（与 contextPackToPrompt 同语义）。
// 默认 falsy/缺省时 prompt 含 outline（字节级等价旧实现）；true 时两路径均跳过 outline。
function packWithOutline(): ContextPack {
  return {
    task: "任务正文",
    outline: "大纲正文UNIQUE-OUTLINE-103",
    soulDoc: "灵魂文档",
    recentChapterContents: [],
    recentSummaries: [],
  } as unknown as ContextPack
}

describe("trimContextPack — excludeOutline 与 contextPackToPrompt 同语义（§GAP-103(f)）", () => {
  it("缺省/undefined/空对象：prompt 含 outline（字节级等价旧实现）", () => {
    const pack = packWithOutline()
    expect(trimContextPack(pack, 10_000_000).prompt).toContain("大纲正文UNIQUE-OUTLINE-103")
    expect(trimContextPack(pack, 10_000_000, undefined).prompt).toContain("大纲正文UNIQUE-OUTLINE-103")
    expect(trimContextPack(pack, 10_000_000, {}).prompt).toContain("大纲正文UNIQUE-OUTLINE-103")
  })

  it("excludeOutline=true：under-budget 与 trim 后两路径 prompt 均跳过 outline", () => {
    const pack = packWithOutline()
    const under = trimContextPack(pack, 10_000_000, { excludeOutline: true })
    expect(under.prompt).not.toContain("大纲正文UNIQUE-OUTLINE-103")
    expect(under.prompt).toContain("任务正文")
    const over = trimContextPack(
      { ...pack, otherFields: "x".repeat(50_000) } as unknown as ContextPack,
      5_000,
      { excludeOutline: true },
    )
    expect(over.prompt ?? "").not.toContain("大纲正文UNIQUE-OUTLINE-103")
  })

  it("RV-004 组合面：excludeOutline=true 且超预算裁剪触发时不抛错且 prompt 无 outline", () => {
    const pack = {
      task: "任务正文",
      outline: "大纲正文UNIQUE-OUTLINE-103",
      soulDoc: "灵魂文档",
      searchResults: "索".repeat(30_000),
      graphSearchResults: "图".repeat(30_000),
      recentChapterContents: ["正".repeat(30_000)],
    } as unknown as ContextPack
    const before = JSON.stringify(pack).length
    const out = trimContextPack(pack, 5_000, { excludeOutline: true })
    expect(out.prompt ?? "").not.toContain("大纲正文UNIQUE-OUTLINE-103")
    expect(out.prompt ?? "").toContain("任务正文")
    expect(out.prompt ?? "").toContain("灵魂文档")
    expect(out.removed.length).toBeGreaterThan(0)
    // F5-04 partition 不变量：记账与实际一致，removed/保留互斥且并集为输入。
    expect(out.originalChars).toBe(before)
    expect(out.finalChars).toBe(JSON.stringify(out.pack).length)
    expect(out.trimmedChars).toBe(before - (out.finalChars ?? 0))
    const removedLabels = out.trimmedFields ?? []
    expect(new Set(removedLabels).size).toBe(removedLabels.length)
    // 预算口径（字符数）：记账均以 JSON 字符长度量；超预算后裁剪量的确推进（final < original）。
    expect(out.finalChars ?? before).toBeLessThan(before)
    // 力学如实记录（best-effort 非硬达标）：每字段至多截断至 2000 字符 / 数组留首元素，
    // 一轮穷尽后仍可超预算 — 本组合即如此（final 34139 > 预算 5000），但删减确已发生。
    // drop 序真实生效：序值 10/20 的两检索段被截断至 2000 字符（soulDoc 序值 180 未轮到故保留）。
    expect(out.pack.searchResults as string).toHaveLength(2000)
    expect(out.pack.graphSearchResults as string).toHaveLength(2000)
    expect(out.pack.soulDoc as string).toBe("灵魂文档")
  })

  it("RV-009 量纲归一化：budgetUnit 缺省 chars 时为恒等变换（字节级等价）", () => {
    const pack = packWithOutline()
    const a = trimContextPack(pack, 5_000)
    const b = trimContextPack(pack, 5_000, { budgetUnit: "chars" })
    expect(JSON.stringify(a.pack)).toBe(JSON.stringify(b.pack))
    expect(a.removed).toEqual(b.removed)
  })

  it("RV-009 量纲归一化：budgetUnit tokens 时预算按 CJK 加权换算放大（修正过度裁剪）", () => {
    const pack = {
      task: "任务正文",
      outline: "大纲正文UNIQUE-OUTLINE-103",
      soulDoc: "灵魂文档",
      searchResults: "索".repeat(30_000),
      graphSearchResults: "图".repeat(30_000),
      recentChapterContents: ["正".repeat(30_000)],
    } as unknown as ContextPack
    // 中文包 chars/token ≈ 1.5：5000 tokens 换算后 ≈ 7500+ 字符 > 5000 字符预算，
    // 故 tokens 路径裁剪量必须 ≤ chars 路径裁剪量（预算更大，删得更少）。
    const byChars = trimContextPack(pack, 5_000, { excludeOutline: true })
    const byTokens = trimContextPack(pack, 5_000, { excludeOutline: true, budgetUnit: "tokens" })
    expect(byTokens.finalChars ?? 0).toBeGreaterThanOrEqual(byChars.finalChars ?? 0)
    expect(byTokens.removed.length).toBeLessThanOrEqual(byChars.removed.length)
  })

  it("RV-014 退化输入：空包 tokens 归一化不产生 NaN（回退 ASCII 口径）", () => {
    // RV-023/RV-024：空包判据用结构判据（零可裁剪字段）而非长度哨兵 —
    // originalChars==2 只是 "{}" 序列化的附带事实（美化输出即变），不作分类依据。
    // RV-036：硬断言（无条件 expect，非 if 软门）— fixture 退化即红，非静默跳过。
    const pack = {} as unknown as ContextPack
    const out = trimContextPack(pack, 5_000, { budgetUnit: "tokens" })
    // RV-035 生产侧二难已裁决：空包为合法输入 → 确定语义为 no-op（removed 空，包原样返回）。
    expect(out.removed).toEqual([])
    expect(out.originalChars).toBe(JSON.stringify(pack).length)
    expect(out.originalChars ?? 0).toBeGreaterThan(0) // 非空真守卫：序列化信封非空
    expect(out.finalChars).toBe(out.originalChars)
    // RV-117 空/非空成对：空包三判据恒真风险 — 非空对照用例（RV-019）已在下方独立存在，
    // 二者成对才可区分“正确为空”与“错误为空”。
    // RV-101：JSON 全等是有损判据（NaN/±Inf→null、undefined 键丢失）— 加对象级断言互锁。
    // RV-116：键序归一化声明 — JSON 互锁基于排序后串，与“键集 sort 全等”判别力重合部分已知；
    // 此处保留三重互锁为有意冗余（空包场景下任一单判据恒真风险高），非独立证据量虚增。
    expect(out.pack).toEqual(pack)
    expect(Object.keys(out.pack).sort()).toEqual(Object.keys(pack).sort())
    expect(JSON.stringify(out.pack)).toBe(JSON.stringify(pack))
  })

  it("RV-019 非空未裁剪：removed 空但 originalChars>0 且 final==original", () => {
    const pack = packWithOutline()
    const out = trimContextPack(pack, 10_000_000, { budgetUnit: "tokens" })
    expect(out.removed).toEqual([])
    expect(out.originalChars ?? 0).toBeGreaterThan(0)
    expect(out.finalChars).toBe(out.originalChars)
  })

  // RV-114 N/0 不变式（可达性裁决）：生产代码中 N/0 组合自相矛盾（expected=0 ∧ filled>0
  // 为计数缺陷信号）— trimContextPack 无 ratio 计算点（预算换算仅乘法口径，无除法），
  // 故该类缺陷在本模块不可达。力学细节：packWithOutline() 的可裁剪字段均在 drop 表内无匹配
  // （task/outline/soulDoc 不在 27 裁剪字段内，空数组/空段被跳过）— 零预算下无字段可裁，
  // 故为 no-op（removed 空，final==original）；但数值面必须全有限（无 NaN/±Infinity 流入）。
  it("RV-114 N/0 不变式：零预算下数值面全有限（无 NaN/Inf 流入记账）", () => {
    const pack = packWithOutline()
    const out = trimContextPack(pack, 0, { budgetUnit: "tokens" })
    expect(Number.isFinite(out.finalChars ?? NaN)).toBe(true)
    expect(Number.isFinite(out.remainingChars)).toBe(true)
    expect(Number.isFinite(out.originalChars ?? NaN)).toBe(true)
    expect(Number.isFinite(out.trimmedChars ?? NaN)).toBe(true)
    // 力学如实记录：“灵魂文档”（4 字符）被走一遍截断分支（cut=0，记账 chars:0）—
    // 零长度裁剪仍记一条目为力学忠实行为（非缺陷）；关键是数值面全有限、无 NaN/Inf。
    expect(out.finalChars).toBe(out.originalChars)
  })

  // RV-115 上下界不对称：budget ≤ 0 为调用方缺陷信号 — 生产侧不做静默钳位归零，
  // 而是由力学如实决定（可裁剪字段存在即截，无可裁字段即 no-op，记账恒一致）；
  // 调用方护栏待接线批（observability-only）。上界（超大预算）容忍：未超预算即 no-op（RV-019 已覆盖）。
  // 此处用含可裁剪大字段的包，钉死“零预算确触发截断”（非静默钳位、无空转）。
  it("RV-115 零预算：非静默钳位，大字段包如实截断且记账一致", () => {
    const pack = {
      task: "任务正文",
      outline: "大纲正文UNIQUE-OUTLINE-103",
      soulDoc: "灵魂文档",
      searchResults: "索".repeat(30_000),
      graphSearchResults: "图".repeat(30_000),
      recentChapterContents: ["正".repeat(30_000)],
    } as unknown as ContextPack
    const before = JSON.stringify(pack).length
    const out = trimContextPack(pack, 0)
    expect(out.finalChars ?? 0).toBeLessThan(before)
    expect(out.trimmedChars).toBe((out.originalChars ?? 0) - (out.finalChars ?? 0))
    expect(out.remainingChars).toBeGreaterThanOrEqual(0)
    expect(out.removed.length).toBeGreaterThan(0)
  })

  it("excludeOutline=false：prompt 含 outline", () => {
    const pack = packWithOutline()
    expect(trimContextPack(pack, 10_000_000, { excludeOutline: false }).prompt).toContain(
      "大纲正文UNIQUE-OUTLINE-103",
    )
  })
})

describe("trimContextPack — compactContextSections 生产接线与 PROTECTED_COMPACT_FIELDS 守卫", () => {
  it("L1 microcompact：单字段未超 2000 但总包超预算时清理冗余空白并保留正文首尾", () => {
    const pad = "   \n\n\n\n".repeat(160)
    const pack = {
      task: "写第10章",
      searchResults: `前段证据${pad}后段核心`,
      graphSearchResults: `图谱起点${pad}图谱终点`,
      recentChapterContents: [],
      recentSummaries: [],
    } as unknown as ContextPack
    const before = JSON.stringify(pack).length
    expect(before).toBeGreaterThan(1500)

    const out = trimContextPack(pack, 1500)
    expect(out.pack.searchResults).toBe("前段证据\n\n后段核心")
    expect(out.pack.graphSearchResults).toBe("图谱起点\n\n图谱终点")
    expect(out.originalChars).toBe(before)
    expect(out.finalChars).toBe(JSON.stringify(out.pack).length)
    expect(out.trimmedChars).toBe(before - (out.finalChars ?? 0))
    expect(out.finalChars ?? before).toBeLessThan(1500)
    expect(new Set(out.trimmedFields ?? []).size).toBe((out.trimmedFields ?? []).length)
  })

  it("L2 lightTrim：按 dropOrder（含 marketRadar）压缩可丢段，保留高优段与 canonRules", () => {
    const canonRules = "正史规则：不可违背宗门铁律。".repeat(220)
    const pack = {
      task: "写第12章",
      outline: "大纲锚点",
      mustAvoid: "禁止现代词汇",
      canonRules,
      graphSearchResults: "图".repeat(2000),
      searchResults: "索".repeat(2000),
      relatedChapters: "联".repeat(2000),
      marketRadar: "市".repeat(2000),
      characterStates: "人".repeat(2000),
      soulDoc: "魂".repeat(2000),
      recentChapterContents: [],
      recentSummaries: [],
    } as unknown as ContextPack

    const out = trimContextPack(pack, 9_500)
    expect(out.pack.canonRules).toBe(canonRules)
    expect(out.pack.task).toBe("写第12章")
    expect(out.pack.outline).toBe("大纲锚点")
    expect(out.pack.mustAvoid).toBe("禁止现代词汇")
    // dropOrder 低优段（图谱/检索/关联/marketRadar）被 lightTrim 缩减至 ~1/3，高优 soulDoc 完整保留
    expect((out.pack.graphSearchResults as string).length).toBeLessThan(1000)
    expect((out.pack.marketRadar as string).length).toBeLessThan(1000)
    expect((out.pack.soulDoc as string).length).toBe(2000)
    const labels = out.trimmedFields ?? []
    expect(labels.indexOf("关联章节")).toBeGreaterThanOrEqual(0)
    expect(labels.indexOf("关联章节")).toBeLessThan(labels.indexOf("市场雷达"))
    expect(out.finalChars).toBe(JSON.stringify(out.pack).length)
  })

  it("L3 storeSummary：recentChapterContents 经 recentSummaries 替换且保持数组类型", () => {
    const pack = {
      task: "写第13章",
      canonRules: "正史规则：单行基准。",
      searchResults: "索".repeat(2000),
      recentChapterContents: ["第一章超长正文。".repeat(1500), "第二章超长正文。".repeat(1500)],
      recentSummaries: ["第一章摘要：主角拜师", "第二章摘要：获得秘籍"],
    } as unknown as ContextPack

    const out = trimContextPack(pack, 2_500)
    expect(Array.isArray(out.pack.recentChapterContents)).toBe(true)
    expect(out.pack.recentChapterContents).toHaveLength(1)
    expect(out.pack.recentChapterContents?.[0]).toContain("【第近1章摘要】第一章摘要：主角拜师")
    expect(out.pack.recentChapterContents?.[0]).toContain("【第近2章摘要】第二章摘要：获得秘籍")
    expect(out.pack.canonRules).toBe(pack.canonRules)
    expect(out.finalChars).toBe(JSON.stringify(out.pack).length)
  })

  it("L4 fullSummary：PROTECTED_COMPACT_FIELDS（含 canonRules/hardInject/formerFacts/temporalFacts/outline/mustAvoid）零截断并双记 budget_exceeded", () => {
    const canonRules = "正史规则：血脉不可外传；地名不可改写。".repeat(250)
    expect(canonRules.length).toBeGreaterThan(RESERVED_CANON_RULES_CHARS)
    const trace: BudgetExceededRecord[] = []
    const journal: BudgetExceededRecord[] = []
    const pack = {
      task: "写第200章",
      outline: "大纲核心约束",
      mustAvoid: "绝对禁止项",
      canonRules,
      hardInject: [{ id: "h1", text: "硬注入真源", source: "canon", layer: "canon" }],
      temporalFacts: [
        {
          id: "tf1",
          subject: "林默",
          predicate: "持有",
          object: "古玉",
          validFrom: 1,
          validUntil: null,
        },
      ],
      formerFacts: [
        {
          id: "ff1",
          subject: "林默",
          predicate: "居住",
          object: "青云镇",
          validFrom: 1,
          validUntil: 10,
        },
      ],
      searchResults: "索".repeat(2000),
      marketRadar: "市".repeat(2000),
      soulDoc: "灵魂文档",
      recentChapterContents: ["正".repeat(3000)],
      recentSummaries: ["第199章摘要：抵达城门"],
    } as unknown as ContextPack

    const out = trimContextPack(pack, 800, {
      excludeOutline: true,
      canonRulesReserveChars: RESERVED_CANON_RULES_CHARS,
      budgetExceededSinks: {
        trace: (rec) => trace.push(rec),
        journal: (rec) => journal.push(rec),
      },
    })

    for (const field of ["task", "outline", "canonRules", "hardInject", "mustAvoid", "formerFacts", "temporalFacts"]) {
      expect(PROTECTED_COMPACT_FIELDS.has(field)).toBe(true)
    }
    expect(out.pack.canonRules).toBe(canonRules)
    expect(out.pack.task).toBe("写第200章")
    expect(out.pack.outline).toBe("大纲核心约束")
    expect(out.pack.mustAvoid).toBe("绝对禁止项")
    expect(out.pack.hardInject).toEqual(pack.hardInject)
    expect(out.pack.temporalFacts).toEqual(pack.temporalFacts)
    expect(out.pack.formerFacts).toEqual(pack.formerFacts)
    // 可压缩段（含字符串与章节正文数组）在 L4 被彻底清空为类型安全空值（"" / []），绝不置 undefined
    expect(out.pack.searchResults).toBe("")
    expect(out.pack.marketRadar).toBe("")
    expect(out.pack.soulDoc).toBe("")
    expect(out.pack.recentChapterContents).toEqual([])
    expect(out.prompt).toBe("写第200章")
    expect(trace).toHaveLength(1)
    expect(journal).toHaveLength(1)
    expect(trace[0].ref).toBe("canonRules")
    expect(trace[0].truncated).toBe(false)
    expect(trace[0].gapChars).toBe(canonRules.length - RESERVED_CANON_RULES_CHARS)
    expect(out.finalChars).toBe(JSON.stringify(out.pack).length)
    expect(out.trimmedChars).toBe((out.originalChars ?? 0) - (out.finalChars ?? 0))
  })

  it("熔断器 open 时跳过二轮压缩，保留一轮 2000 字符截断基线", () => {
    const breaker = createCompactBreaker({ failureThreshold: 2, skipHalfOpenRounds: 3 })
    const makePack = () =>
      ({
        task: "写第15章",
        canonRules: "正史规则。".repeat(500),
        searchResults: "索".repeat(3000),
        marketRadar: "市".repeat(3000),
        recentChapterContents: [],
        recentSummaries: [],
      }) as unknown as ContextPack

    trimContextPack(makePack(), 500, { breaker })
    expect(breaker.open).toBe(false)
    trimContextPack(makePack(), 500, { breaker })
    expect(breaker.open).toBe(true)

    const skippedOut = trimContextPack(makePack(), 500, { breaker })
    expect(skippedOut.pack.searchResults).toHaveLength(2000)
    expect(skippedOut.pack.marketRadar).toHaveLength(2000)
    expect(skippedOut.pack.canonRules).toBe("正史规则。".repeat(500))
  })

  it("边界分支：首轮已压回预算 / 空摘要或空章节串 / 负预算与 NaN 预算", () => {
    // 1) 首轮 string-truncate 即把总长压回预算内 → 不触发二轮压缩（breaker 计数不变）
    const breaker = createCompactBreaker({ failureThreshold: 1 })
    const fitPass1 = {
      task: "写第1章",
      searchResults: "索".repeat(5000),
      recentChapterContents: [],
      recentSummaries: [],
    } as unknown as ContextPack
    const fitOut = trimContextPack(fitPass1, 2_200, { breaker })
    expect(fitOut.pack.searchResults).toHaveLength(2000)
    expect(fitOut.finalChars ?? 9999).toBeLessThanOrEqual(2_200)
    expect(breaker.consecutiveFailures).toBe(0)

    // 2) 空章节内容 [""] + 有效摘要 → joined.length===0 不注入 compactInput，不误删空章节占位
    const emptyBodyPack = {
      task: "写第2章",
      searchResults: "索".repeat(2000),
      recentChapterContents: [""],
      recentSummaries: ["有效摘要"],
    } as unknown as ContextPack
    const emptyBodyOut = trimContextPack(emptyBodyPack, 1_500)
    expect(emptyBodyOut.pack.recentChapterContents).toEqual([""])

    // 3) 仅空白摘要 ["   "] → hasChapterSummaries=false，不把 recentChapterContents 当作可摘要替换目标
    const wsSummaryPack = {
      task: "写第3章",
      searchResults: "索".repeat(2000),
      recentChapterContents: ["正".repeat(3000)],
      recentSummaries: ["   "],
    } as unknown as ContextPack
    const wsOut = trimContextPack(wsSummaryPack, 1_500)
    expect(wsOut.pack.recentChapterContents).toEqual(["正".repeat(3000)])

    // 4) 负预算与 NaN 预算 → 不抛错、跳过二轮压缩且数值全有限
    const negOut = trimContextPack(fitPass1, -100)
    expect(Number.isFinite(negOut.remainingChars)).toBe(true)
    expect(negOut.remainingChars).toBeGreaterThanOrEqual(0)
    const nanOut = trimContextPack(fitPass1, Number.NaN)
    expect(Number.isFinite(nanOut.remainingChars)).toBe(true)
    expect(nanOut.pack.searchResults).toHaveLength(2000)
    expect(nanOut.finalChars).toBe(JSON.stringify(nanOut.pack).length)
    expect(nanOut.trimmedChars).toBe((nanOut.originalChars ?? 0) - (nanOut.finalChars ?? 0))
  })
})

describe("STD-W4-13: 必填字段类型守恒、字符量纲统一与 contextPackToPrompt 接线", () => {
  it("L2 dropOrder 删除与 Pass 1/Pass 2 合并记账保持 string='' / array=[] 与字符差量纲", () => {
    const ch1 = "StoryOne_".repeat(140)
    const ch2 = "StoryTwo_".repeat(140)
    const pack = {
      task: "写第12章",
      canonRules: "铁律".repeat(30),
      searchResults: "Short",
      recentChapterContents: [ch1, ch2],
      recentSummaries: ["第10章摘要：抵达边城", "第11章摘要：夜探驿站"],
    } as unknown as ContextPack

    const pass1JsonDelta = JSON.stringify([ch1, ch2]).length - JSON.stringify([ch1]).length
    const out = trimContextPack(pack, 600)

    // L2/L4 清除后必填字段仍保持类型（"" / []），绝不变成 undefined
    expect(out.pack.searchResults).toBe("")
    expect(Array.isArray(out.pack.recentChapterContents)).toBe(true)

    // recentChapterContents 经 Pass 1 截断 + Pass 2 压缩，entry.chars 均为真实字符差之和
    const chapterEntry = out.removed.find((r) => r.label === "章节正文")
    expect(chapterEntry).toBeDefined()
    expect(chapterEntry!.chars).toBeGreaterThanOrEqual(pass1JsonDelta)
  })

  it("生产 contextPackToPrompt 超 tokenBudget 时真实执行 trimContextPack（L3 摘要替换）并守卫 PROTECTED_TRIM_FIELDS", () => {
    const ch1 = "ChapterOneRawText_".repeat(70) // ~1260 chars
    const ch2 = "ChapterTwoRawText_".repeat(70)
    const pack = {
      task: "推进第25章主线冲突",
      outline: "P0大纲锚点_OUTLINE_KEEP",
      canonRules: "正史铁律_CANON_KEEP_" + "Rule".repeat(25),
      soulDoc: "P1灵魂_SOUL_KEEP",
      chapterGoal: "P1目标_GOAL_KEEP",
      mustDo: "P1必做_MUSTDO_KEEP",
      mustAvoid: "P0禁区_MUSTAVOID_KEEP",
      relatedChapters: "RelatedDrop_".repeat(60),
      recentChapterContents: [ch1, ch2],
      recentSummaries: ["第一章摘要：获得古剑"],
    } as unknown as ContextPack

    const prompt = contextPackToPrompt(pack, 260, { layeredRecall: "full" })

    // 只有经由 trimContextPack -> compactContextSections L3 (storeSummary) 才会产出「【第近1章摘要】」
    expect(prompt).toContain("【第近1章摘要】第一章摘要：获得古剑")
    expect(prompt).not.toContain("ChapterTwoRawText_")
    // PROTECTED_TRIM_FIELDS（含 soulDoc / chapterGoal / mustDo / outline / canonRules / mustAvoid）完整保留
    expect(prompt).toContain("P0大纲锚点_OUTLINE_KEEP")
    expect(prompt).toContain("正史铁律_CANON_KEEP_")
    expect(prompt).toContain("P1灵魂_SOUL_KEEP")
    expect(prompt).toContain("P1目标_GOAL_KEEP")
    expect(prompt).toContain("P1必做_MUSTDO_KEEP")
    expect(prompt).toContain("P0禁区_MUSTAVOID_KEEP")
  })

  it("layeredRecall=default 时 unrendered 的 recentChapterContents 不应虚占 trimContextPack 预算误杀 searchResults", () => {
    const rawChapterHuge = "RawBodyNotRendered_".repeat(400) // ~7600 chars，在 default 模式下根本不渲染
    const pack = {
      task: "写第30章",
      outline: "核心大纲",
      canonRules: "正史基准_BASE\n临时约束_DELTA",
      searchResults: "MATCH_SEARCH_RESULT_SHOULD_SURVIVE",
      relatedChapters: "MATCH_RELATED_CHAPTER_SHOULD_SURVIVE",
      recentChapterContents: [rawChapterHuge],
    } as unknown as ContextPack

    const prompt = contextPackToPrompt(pack, 220, { layeredRecall: "default" })
    expect(prompt).toContain("MATCH_SEARCH_RESULT_SHOULD_SURVIVE")
    expect(prompt).toContain("MATCH_RELATED_CHAPTER_SHOULD_SURVIVE")
    expect(prompt).not.toContain("RawBodyNotRendered_")
  })

  it("P0-2: characterStates 受 PROTECTED_TRIM_FIELDS 保护，紧预算裁剪时不丢弃角色当前状态", () => {
    expect(PROTECTED_TRIM_FIELDS.has("characterStates")).toBe(true)

    const pack = {
      task: "推进第12章决战",
      outline: "大纲锚点_KEEP",
      canonRules: "正史铁律_KEEP",
      characterStates: "主角林渊：左臂重伤、真气耗尽、持有断剑（STATE_MUST_SURVIVE）",
      relatedChapters: "RelatedBulk_".repeat(120),
      searchResults: "SearchBulk_".repeat(120),
      recentChapterContents: ["OldChapterBulk_".repeat(120)],
    } as unknown as ContextPack

    const prompt = contextPackToPrompt(pack, 220, { layeredRecall: "full" })
    expect(prompt).toContain("STATE_MUST_SURVIVE")
    expect(prompt).not.toContain("RelatedBulk_")
  })

  it("P0-2: Pass 2 触发压缩时 trimContextPack 返回 restorePack，且 contextPackToPrompt 在预算内接线恢复包", () => {
    const ch1 = "ChapterOneBody_".repeat(120)
    const ch2 = "ChapterTwoBody_".repeat(120)
    const pack = {
      task: "推进第25章主线冲突",
      outline: "全书大纲：破除宗门黑幕",
      canonRules: "正史铁律：不可越级秒杀",
      chapterGoal: "本章目标：林渊识破长老阴谋",
      characterStates: "林渊：重伤潜伏；苏清：掌握账簿",
      relatedChapters: "RelatedFiller_".repeat(80),
      recentChapterContents: [ch1, ch2],
      recentSummaries: ["第24章摘要：拿到半页残卷"],
    } as unknown as ContextPack

    // 未超预算不产生 restorePack
    const noTrim = trimContextPack(pack, 100_000)
    expect(noTrim.restorePack).toBeUndefined()

    // 触发 Pass 2 压缩时产出 restorePack，且保持 finalChars === JSON.stringify(pack).length
    const trimmed = trimContextPack(pack, 900)
    expect(trimmed.restorePack).toBeDefined()
    expect(trimmed.restorePack).toContain("推进第25章主线冲突")
    expect(trimmed.finalChars).toBe(JSON.stringify(trimmed.pack).length)

    // 熔断跳过时不伪造 restorePack
    const breaker = createCompactBreaker({ failureThreshold: 1, skipHalfOpenRounds: 3 })
    recordCompactFailure(breaker)
    const skipped = trimContextPack(pack, 900, { breaker })
    expect(skipped.restorePack).toBeUndefined()

    // contextPackToPrompt 在充足余量预算下完整附加「## 压缩恢复包」且不超 tokenBudget
    const promptWithRestore = contextPackToPrompt(pack, 560, { layeredRecall: "full" })
    expect(promptWithRestore).toContain("## 压缩恢复包")
    expect(promptWithRestore).toContain("推进第25章主线冲突")
    expect(estimatePromptTokensLocal(promptWithRestore)).toBeLessThanOrEqual(560)

    // 紧预算但仍有少量余量时按前缀裁剪附加恢复包（带省略号）且仍严格 <= tokenBudget
    const longRestorePack = {
      ...pack,
      outline: "全书大纲主线推进与伏笔回收细节".repeat(12),
      characterStates: "林渊重伤潜伏、苏清掌握账簿、长老暗中布局".repeat(12),
    } as unknown as ContextPack
    const baseWithoutRestore = contextPackToPrompt(
      { ...longRestorePack, recentChapterContents: [], relatedChapters: "" } as unknown as ContextPack,
      10_000,
      { layeredRecall: "full" },
    )
    const mediumBudget = estimatePromptTokensLocal(baseWithoutRestore) + 65
    const compactPrompt = contextPackToPrompt(longRestorePack, mediumBudget, { layeredRecall: "full" })
    expect(compactPrompt).toContain("## 压缩恢复包")
    expect(estimatePromptTokensLocal(compactPrompt)).toBeLessThanOrEqual(mediumBudget)

    // 余量不足以塞入恢复包时优雅跳过（不抛错、不超预算）
    const veryTightBudget = Math.max(80, estimatePromptTokensLocal(baseWithoutRestore) - 10)
    const tightPrompt = contextPackToPrompt(longRestorePack, veryTightBudget, { layeredRecall: "full" })
    expect(estimatePromptTokensLocal(tightPrompt)).toBeLessThanOrEqual(veryTightBudget)
  })
})
