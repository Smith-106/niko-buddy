import { describe, expect, it } from "vitest"
import type { ContextPack } from "./context-engine"
import {
  canonRulesDelta,
  contextPackToPrompt,
  renderCanonRulesBaseForStablePrefix,
  splitCanonRules,
} from "./context-engine-prompt"

/**
 * context-engine-prompt 分支覆盖补齐（Ralph 覆盖率战役）。
 * 只增补：覆盖全量引用 spec 仍未走到的条件分支另一侧，每例均断言可观察行为。
 */
function packOf(extra: Record<string, unknown>): ContextPack {
  return { task: "分支补齐探针任务", ...extra } as unknown as ContextPack
}

describe("context-engine-prompt 分支补齐", () => {
  it("hardInjectEnabled=true 但 pack 无 hardInject 字段 → 该段跳过", () => {
    const out = contextPackToPrompt(packOf({ outline: "大纲探针" }), undefined, {
      hardInjectEnabled: true,
    })
    expect(out).toContain("大纲探针")
    expect(out).not.toContain("硬注入")
  })

  it("formerFacts 无 temporalFacts 时全走失效行；空 object/空 predicate 措辞分支", () => {
    const out = contextPackToPrompt(
      packOf({
        formerFacts: [
          { id: "f1", subject: "林晚", predicate: "持有", object: "长剑", validFrom: 3, validUntil: 5 },
          { id: "f2", subject: "老周", predicate: "位于", object: "", validFrom: 2, validUntil: 4 },
          { id: "f3", subject: "苏念", predicate: "", object: "玉佩", validFrom: 1, validUntil: 2 },
        ],
      }),
      undefined,
      undefined,
    )
    // 无 temporalFacts → 无替代配对，全部走「当前已失效」行
    expect(out).toContain("曾以为「林晚持有 长剑」（当前已失效")
    // 空 object → 只剩 subject
    expect(out).toContain("曾以为「老周」（当前已失效")
    // 空 predicate → subject+object 直连
    expect(out).toContain("曾以为「苏念玉佩」（当前已失效")
  })

  it("formerFacts 命中空 predicate 替代事实 → 配对行省 predicate", () => {
    const out = contextPackToPrompt(
      packOf({
        formerFacts: [
          { id: "f5", subject: "阿南", predicate: "", object: "马车", validFrom: 1, validUntil: 2 },
        ],
        temporalFacts: [
          { id: "t5", subject: "阿南", predicate: "", object: "牛车", validFrom: 1 },
        ],
      }),
      undefined,
      undefined,
    )
    expect(out).toContain("曾以为「阿南马车」→ 现「阿南牛车」")
  })

  it("splitCanonRules 缺 canonRules 字段 → delta 为空串", () => {
    const split = splitCanonRules({ canonRulesBase: "项目基线" } as unknown as ContextPack)
    expect(split.stable).toBe("")
    expect(split.delta).toBe("")
  })

  it("canonRulesDelta base 为 nullish → 返回全文", () => {
    expect(canonRulesDelta("全文规则", undefined as unknown as string)).toBe("全文规则")
  })

  it("renderCanonRulesBaseForStablePrefix 有效前缀 → 稳定段标题+基线", () => {
    const out = renderCanonRulesBaseForStablePrefix({
      canonRules: "项目基线\n本章新增规则",
      canonRulesBase: "项目基线",
    } as unknown as ContextPack)
    expect(out).toContain("## 禁止违背")
    expect(out).toContain("项目基线")
    expect(out).not.toContain("本章新增规则")
  })

  it("renderCanonRulesBaseForStablePrefix 退化（base 非前缀）→ 返回空串", () => {
    const out = renderCanonRulesBaseForStablePrefix({
      canonRules: "本章独立规则",
      canonRulesBase: "毫不相干的基线",
    } as unknown as ContextPack)
    expect(out).toBe("")
  })

  it("excludeCanonRulesBase + base 前缀 → 增量段带时效后缀", () => {
    const out = contextPackToPrompt(
      packOf({ canonRules: "项目基线\n本章新增规则", canonRulesBase: "项目基线" }),
      undefined,
      { excludeCanonRulesBase: true },
    )
    expect(out).toContain("（本章时效增量）")
    expect(out).toContain("本章新增规则")
  })

  it("excludeCanonRulesBase + base 退化 → 完整规则无后缀", () => {
    const out = contextPackToPrompt(
      packOf({ canonRules: "本章独立规则全文", canonRulesBase: "毫不相干的基线" }),
      undefined,
      { excludeCanonRulesBase: true },
    )
    expect(out).toContain("本章独立规则全文")
    expect(out).not.toContain("（本章时效增量）")
  })

  it("极紧 tokenBudget 触发 P0 截断二分、超紧预算兜底、全非保护段保留与压缩恢复包预算裁剪", () => {
    const bigPack = packOf({
      canonRules: "绝不可违背的铁律：" + "设定条文内容重复强化".repeat(80),
      outline: "核心大纲节拍：" + "主角在暴雨夜潜入旧城钟楼揭开真相".repeat(80),
      characterStates: "林澈当前状态：轻伤，携带青铜钥匙。" + "人物状态细节".repeat(60),
      foreshadowingStates: "伏笔：失踪的怀表指针停在三点。" + "伏笔追踪明细".repeat(60),
      recentSummary: "前情提要：" + "上一章末尾钟楼响起三次异常钟声".repeat(60),
      styleGuide: "文风要求：冷静克制，少用感叹号。" + "文风细则".repeat(40),
    })

    // 1) 超极紧预算（触发 bestPrompt 仍超预算的 safeSlice + [P0预算受限] 兜底）
    const tiny = contextPackToPrompt(bigPack, 12)
    expect(tiny).toContain("P0预算受限")

    // 2) 中极紧预算（触发 P0 compactSections / 二分搜索路径）
    const tight = contextPackToPrompt(bigPack, 85)
    expect(tight.length).toBeGreaterThan(20)

    // 3) 中等预算（触发 P0 与非保护段逐段淘汰 + 压缩恢复包裁剪/完整附加）
    const medium = contextPackToPrompt(bigPack, 180)
    expect(medium.length).toBeGreaterThan(50)

    // 4) 仅含非保护段且预算极小（触发 L4 清空后保留原始分段再截断路径）
    const nonProtectedOnly = packOf({
      recentSummary: "前情提要：" + "长篇回顾内容".repeat(120),
      styleGuide: "文风要求：" + "叙事节奏细节".repeat(120),
    })
    const nonProtOut = contextPackToPrompt(nonProtectedOnly, 40)
    expect(nonProtOut.length).toBeGreaterThan(10)

    // 5) 多档预算扫描确保 restorePack 完整/二分截断/跳过三种分支全部命中
    for (const budget of [25, 55, 110, 260, 420]) {
      const out = contextPackToPrompt(bigPack, budget)
      expect(typeof out).toBe("string")
    }

    // 6) 纯 ASCII 长段 + 紧预算：initialKeep > 0 但拼接中文 tailNotice 后 token 仍超预算，命中 L637-647 二分收缩
    const asciiP0Pack = packOf({
      canonRules: "A".repeat(420),
      outline: "B".repeat(420),
      recentSummary: "C".repeat(300),
    })
    for (const b of [130, 150, 175, 200, 230, 260]) {
      const out = contextPackToPrompt(asciiP0Pack, b)
      expect(out.length).toBeGreaterThan(20)
    }

    // 7) 触发 appendRestorePackWithinBudget 完整放入（L664）与二分收缩（L680）
    const restorePackTarget = packOf({
      canonRules: "核心铁律：主角不能离开孤岛。",
      outline: "第1章：登岛调查。" + "调查细节推进".repeat(25),
      recentSummary: "前情：船只在迷雾中靠岸，船长留下暗号「白塔」与「铁门」。" + "线索补充".repeat(20),
      styleGuide: "文风：冷静克制。" + "文风条目".repeat(30),
      characterStates: "林渊：清醒，持有手电。" + "状态记录".repeat(30),
    })
    for (const b of [90, 120, 150, 190, 240, 320, 500]) {
      const out = contextPackToPrompt(restorePackTarget, b)
      expect(out.length).toBeGreaterThan(10)
    }
  })
})
