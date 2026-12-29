import { describe, expect, it } from "vitest"
import {
  lockProtectedSpans,
  buildPreserveDirective,
  preserveLockToText,
  partitionProperNounCharacters,
} from "./de-ai-preserve-lock"

describe("de-ai-preserve-lock — P1-2 改写前锁定关键内容", () => {
  it("URL 被锁 + 还原", () => {
    const lock = lockProtectedSpans("详情见 https://example.com/doc 继续。")
    expect(lock.spans.some((s) => s.kind === "url")).toBe(true)
    expect(lock.maskedText).not.toContain("https://")
    expect(lock.maskedText).toContain("⟦LOCK")
    const restored = lock.restore(lock.maskedText)
    expect(restored).toContain("https://example.com/doc")
  })

  it("数字/日期被锁", () => {
    const lock = lockProtectedSpans("他在2026年3月15日收到 500 元。")
    const nums = lock.spans.filter((s) => s.kind === "number")
    expect(nums.length).toBeGreaterThanOrEqual(2)
    expect(lock.maskedText).not.toContain("2026")
  })

  it("角色名由 extraProperNouns 动态锁定，不硬编码默认示例角色名", () => {
    // 默认无 extraProperNouns 时，历史测试示例角色名不再全局硬锁
    const defaultLock = lockProtectedSpans("白砚看向苏未晞，王迦与陈烬站在门外。")
    expect(defaultLock.spans).toEqual([])
    expect(defaultLock.maskedText).toBe("白砚看向苏未晞，王迦与陈烬站在门外。")

    // 调用方显式传入专名时正常锁定并按长名优先
    const lock = lockProtectedSpans("白砚看向苏未晞。", {
      extraProperNouns: ["白砚", "苏未晞"],
    })
    const names = lock.spans.filter((s) => s.kind === "properNoun")
    expect(names.length).toBe(2)
    const restored = lock.restore(lock.maskedText)
    expect(restored).toContain("白砚看向苏未晞")
  })

  it("时间词被锁", () => {
    const lock = lockProtectedSpans("三更时分，他起身。")
    expect(lock.spans.some((s) => s.kind === "timePhrase")).toBe(true)
    expect(lock.restore(lock.maskedText)).toContain("三更时分")
  })

  it("引用被锁", () => {
    const lock = lockProtectedSpans("他说：“这件事不能改。”")
    const q = lock.spans.filter((s) => s.kind === "quote")
    expect(q.length).toBeGreaterThan(0)
    expect(lock.restore(lock.maskedText)).toContain("这件事不能改")
  })

  it("对白引语标签不再硬锁（允许去 AI 味删减机械他说/她说道），但引号内对白正文仍完整锁定", () => {
    const lock = lockProtectedSpans("他说：“这件事不能改。”她沉声道：\"别走。\"")
    expect(lock.spans.filter((s) => s.kind === "dialogueTemplate")).toEqual([])
    const quotes = lock.spans.filter((s) => s.kind === "quote").map((s) => s.original)
    expect(quotes).toEqual(["“这件事不能改。”", '"别走。"'])
    expect(lock.maskedText).toContain("他说：⟦LOCK")
    expect(lock.maskedText).toContain("她沉声道：⟦LOCK")
    expect(lock.restore(lock.maskedText)).toBe("他说：“这件事不能改。”她沉声道：\"别走。\"")
  })

  it("restore 对完全未改写的输出幂等", () => {
    const lock = lockProtectedSpans("白砚在2026年说：\"好啊。\" 链接 https://a.b/c", {
      extraProperNouns: ["白砚"],
    })
    const restored = lock.restore(lock.maskedText)
    expect(restored).toBe("白砚在2026年说：\"好啊。\" 链接 https://a.b/c")
  })

  it("placeholder 顺序编号连续", () => {
    const lock = lockProtectedSpans("2026年 白砚 参见 https://x.com 苏未晞 三更时分", {
      extraProperNouns: ["白砚", "苏未晞"],
    })
    const tokens = lock.spans.map((s) => s.token)
    expect(tokens).toEqual(tokens.map((_, i) => `⟦LOCK${i}⟧`))
  })

  it("buildPreserveDirective 空/有 spans", () => {
    expect(buildPreserveDirective([])).toContain("不增删剧情事实")
    const lock = lockProtectedSpans("白砚 2026年", { extraProperNouns: ["白砚"] })
    const directive = buildPreserveDirective(lock.spans)
    expect(directive).toContain("数字/日期")
    expect(directive).toContain("专有名词")
    expect(directive).toContain("⟦LOCK")
  })

  it("preserveLockToText 摘要", () => {
    const lock = lockProtectedSpans("白砚 2026年 https://a.b", { extraProperNouns: ["白砚"] })
    const t = preserveLockToText(lock)
    expect(t).toContain("spans")
  })
})

describe("de-ai-preserve-lock（增补：重叠剪枝 / 空锁报告 / verify 缺失面）", () => {
  it("升序重叠剪枝：外层引号与完整 URL 优先覆盖内层数字与专名，再降序原位替换无漂移", () => {
    const raw = "他说：“林远在2026年就走。” 详见 https://example.com/v2/2026 继续。"
    const lock = lockProtectedSpans(raw, { extraProperNouns: ["林远"] })

    // 升序重叠剪枝：外层整句引号覆盖内层专名“林远”与数字“2026年”；完整 URL 覆盖内层数字“2”“2026”
    expect(lock.spans.map((s) => s.kind)).toEqual(["quote", "url"])
    expect(lock.spans.map((s) => s.original)).toEqual([
      "“林远在2026年就走。”",
      "https://example.com/v2/2026",
    ])
    expect(lock.maskedText).toBe("他说：⟦LOCK0⟧ 详见 ⟦LOCK1⟧ 继续。")
    expect(lock.restore(lock.maskedText)).toBe(raw)
    expect(lock.verify(lock.restore(lock.maskedText))).toEqual({ restored: true, missing: [] })
  })

  it("改写丢失保护片段时 verify 报告缺失项与 restored=false", () => {
    const lock = lockProtectedSpans("白砚在2026年赶到 https://a.b/c", { extraProperNouns: ["白砚"] })
    const broken = lock.maskedText.replace("⟦LOCK0⟧", "")
    const check = lock.verify(broken)
    expect(check.restored).toBe(false)
    expect(check.missing).toContain(lock.spans[0].original)
    expect(check.missing.length).toBeGreaterThanOrEqual(1)
  })

  it("无可保护片段时 maskedText 原样返回、报告为空串、指令回退通用文案", () => {
    const raw = "这里不需要保护任何东西。"
    const lock = lockProtectedSpans(raw)
    expect(lock.spans).toEqual([])
    expect(lock.maskedText).toBe(raw)
    expect(preserveLockToText(lock)).toBe("")
    expect(buildPreserveDirective(lock.spans)).toContain("不增删剧情事实")
  })
})

describe("de-ai-preserve-lock（P0-2b：extraProperNouns / 重复专名全量加锁 / 频次与残余占位符校验）", () => {
  it("支持 extraProperNouns（去重、trim、正则元字符转义与长名优先）", () => {
    const raw = "林远山带林远穿过[秘境]入口，查看A.I.核心。"
    const lock = lockProtectedSpans(raw, {
      extraProperNouns: ["林远", "  林远山 ", "", "   ", "[秘境]", "A.I.", "林远"],
    })
    expect(lock.maskedText).not.toContain("林远")
    expect(lock.maskedText).not.toContain("[秘境]")
    expect(lock.maskedText).not.toContain("A.I.")
    expect(lock.spans.some((s) => s.kind === "properNoun" && s.original === "林远山")).toBe(true)
    expect(lock.spans.some((s) => s.kind === "properNoun" && s.original === "[秘境]")).toBe(true)
    expect(lock.spans.some((s) => s.kind === "properNoun" && s.original === "A.I.")).toBe(true)
    expect(lock.restore(lock.maskedText)).toBe(raw)
    expect(lock.verify(lock.restore(lock.maskedText))).toEqual({ restored: true, missing: [] })
  })

  it("重复专名全部加锁并复用同一 token，局部篡改时 verify 按频次失败", () => {
    const raw = "林远走进旧书摊，林远翻开泛黄册子，林远认出了父亲的字迹。"
    const lock = lockProtectedSpans(raw, { extraProperNouns: ["林远"] })
    expect(lock.spans).toHaveLength(1)
    expect(lock.spans[0]).toMatchObject({
      kind: "properNoun",
      original: "林远",
      token: "⟦LOCK0⟧",
      expectedCount: 3,
    })
    expect(lock.maskedText).toBe("⟦LOCK0⟧走进旧书摊，⟦LOCK0⟧翻开泛黄册子，⟦LOCK0⟧认出了父亲的字迹。")
    const restored = lock.restore(lock.maskedText)
    expect(restored).toBe(raw)
    expect(lock.verify(restored)).toEqual({ restored: true, missing: [] })

    // S0002 同款局部篡改：3 次仅剩 1 次，verify 必须拒收
    const partialMutated = "林墨走进旧书摊，林墨翻开泛黄册子，父亲林远认出了字迹。"
    const check = lock.verify(partialMutated)
    expect(check.restored).toBe(false)
    expect(check.missing).toContain("林远")
  })

  it("原文坐标区间不变式：超长专名相邻其他片段时不发生坐标漂移，外层引用整体锁定且引号外专名独立锁定", () => {
    const raw = "白砚在“2026年东海青铜玄铁锻造工坊遗址启封”时赶到，东海青铜玄铁锻造工坊遗址灯火未熄。"
    const lock = lockProtectedSpans(raw, { extraProperNouns: ["白砚", "东海青铜玄铁锻造工坊遗址"] })
    expect(lock.spans.map((s) => s.token)).toEqual(lock.spans.map((_, i) => `⟦LOCK${i}⟧`))
    expect(lock.spans.map((s) => s.kind)).toEqual(["properNoun", "quote", "properNoun"])
    expect(lock.spans.map((s) => s.original)).toEqual([
      "白砚",
      "“2026年东海青铜玄铁锻造工坊遗址启封”",
      "东海青铜玄铁锻造工坊遗址",
    ])
    expect(lock.restore(lock.maskedText)).toBe(raw)
    expect(lock.verify(lock.restore(lock.maskedText))).toEqual({ restored: true, missing: [] })
  })

  it("存在残余 ⟦LOCKn⟧ 占位符时 verify 必须拒绝通过", () => {
    const raw = "林远在2026年赶到。"
    const lock = lockProtectedSpans(raw, { extraProperNouns: ["林远"] })
    const withResidual = "林远在2026年赶到 ⟦LOCK0⟧"
    const check = lock.verify(withResidual)
    expect(check.restored).toBe(false)
    expect(check.missing).toContain("⟦LOCK0⟧")
  })

  it("partitionProperNounCharacters 按在世状态、死亡章节与状态文案正确分流活跃与已故专名", () => {
    expect(partitionProperNounCharacters(undefined, 5)).toEqual({ activeNames: [], deceasedNames: [] })
    expect(partitionProperNounCharacters(null, 5)).toEqual({ activeNames: [], deceasedNames: [] })

    const result = partitionProperNounCharacters(
      [
        { characterName: "   " },
        { characterName: undefined },
        { characterName: "林远", isAlive: true, status: "在世" },
        { characterName: "旧友", isAlive: false },
        { characterName: "前辈", isAlive: true, deathChapter: 4 },
        { characterName: "今章故人", isAlive: true, deathChapter: 5 },
        { characterName: "阵亡将领", isAlive: true, status: " 阵亡 " },
      ],
      5,
    )
    expect(result.activeNames).toEqual(["林远", "今章故人"])
    expect(result.deceasedNames).toEqual(["旧友", "前辈", "阵亡将领"])

    // 未指定 chapterNumber 时，带 deathChapter 但 isAlive!=false 的角色保持活跃
    const noChap = partitionProperNounCharacters([{ characterName: "前辈", deathChapter: 4 }])
    expect(noChap).toEqual({ activeNames: ["前辈"], deceasedNames: [] })
  })

  it("成对引号栈扫描：处理换行重置、孤立闭引号、嵌套引号、过短/超长引号与同类多片段报告", () => {
    const longInner = "甲".repeat(805)
    const raw = [
      "“未闭合第一行",
      "孤立闭引号”与」以及』还有’后面接“有效对白”。",
      `他低语“啊”又念了一段“${longInner}”`,
      "外层“他说「青铜古剑」在此”收尾\r「回车后引用」",
    ].join("\n")
    const lock = lockProtectedSpans(raw, { extraProperNouns: ["青铜古剑"] })
    const quotes = lock.spans.filter((s) => s.kind === "quote").map((s) => s.original)
    expect(quotes).toContain("“有效对白”")
    expect(quotes).toContain("「回车后引用」")
    expect(quotes).not.toContain("“啊”")
    expect(quotes.some((q) => q.length > 800)).toBe(false)
    expect(lock.restore(lock.maskedText)).toBe(raw)
    expect(lock.verify(lock.restore(lock.maskedText))).toEqual({ restored: true, missing: [] })

    // 多个同类片段（2 个专名 + 2 个引用）覆盖 preserveLockToText 的累计数分支
    const multiLock = lockProtectedSpans("白砚与苏未晞听见“前一句”和“后一句”。", {
      extraProperNouns: ["白砚", "苏未晞"],
    })
    const report = preserveLockToText(multiLock)
    expect(report).toContain("properNoun:2")
    expect(report).toContain("quote:2")
  })
})
