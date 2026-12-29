// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import { checkComplianceAndOriginality } from "./compliance-originality-guard"

describe("checkComplianceAndOriginality", () => {
  it("正常古风权谋/修仙正文不误杀单字，高原创度通过且耗时 < 50ms", () => {
    const literaryProse = [
      "暮色压低了长街飞檐，案上残茶早已凉透。",
      "周守业垂眸看着那份染血的旧契，指尖轻叩红漆桌面，神色未见半点波澜。",
      "「生死契约既已落印，朝堂党争的旧账，便由不得他再赖。」",
    ].join("\n")

    const report = checkComplianceAndOriginality(literaryProse, {
      genre: "古言权谋",
      platform: "qidian",
    })
    expect(report.passed).toBe(true)
    expect(report.hardRedlineCount).toBe(0)
    expect(report.contextualWarningCount).toBe(0)
    expect(report.originalityScore).toBe(100)
    expect(report.clicheHits).toEqual([])
    expect(report.elapsedMs).toBeLessThan(50)
  })

  it("严格阻断绝对红线与自定义红线", () => {
    const text = "反派竟然在纸上写下了自制炸药配方，还提及禁词黑曜秘社。"
    const report = checkComplianceAndOriginality(text, {
      customRedlines: ["黑曜秘社"],
    })

    expect(report.passed).toBe(false)
    expect(report.hardRedlineCount).toBe(2)
    expect(report.complianceHits.every((h) => h.tier === "hard_redline" && h.severity === "p0")).toBe(true)
  })

  it("语境预警输出古制无损代换词库，支持题材软化、平台特化与 strictMode 切换", () => {
    const text = [
      "城外爆发了群体性事件，衙役竟将逆贼斩得肠穿肚烂。",
      "更有一刀劈下，头颅滚落血柱喷涌。",
    ].join("\n")

    const normalTomato = checkComplianceAndOriginality(text, {
      genre: "古代历史",
      platform: "tomato",
      strictMode: false,
    })
    expect(normalTomato.passed).toBe(true)
    expect(normalTomato.hardRedlineCount).toBe(0)
    expect(normalTomato.contextualWarningCount).toBe(3)
    const massHit = normalTomato.complianceHits.find((h) => h.ruleId === "ctx-mass-incident-metaphor")
    expect(massHit?.severity).toBe("p2")
    expect(massHit?.substitutes.length).toBeGreaterThan(0)
    expect(normalTomato.complianceHits.some((h) => h.ruleId === "ctx-tomato-gore-strict")).toBe(true)

    const strictTomato = checkComplianceAndOriginality(text, {
      genre: "古代历史",
      platform: "tomato",
      strictMode: true,
    })
    expect(strictTomato.passed).toBe(false)
  })

  it("检出高频网文套路骨架并扣减 originalityScore，附具体反套路变奏建议", () => {
    const clicheChapter = [
      "「三十年河东，三十年河西，莫欺少年穷！」",
      "她将一纸休书拍在案上，冷声道：「你不过是个废物。」",
      "【叮！恭喜宿主系统激活，发布主线任务！】",
      "「你知道我爹是谁吗？区区蝼蚁竟敢找死！」",
      "众人倒吸一口凉气，全场瞬间鸦雀无声，齐呼恐怖如斯。",
    ].join("\n")

    const report = checkComplianceAndOriginality(clicheChapter, { platform: "general" })
    expect(report.hardRedlineCount).toBe(0)
    expect(report.clicheHits.length).toBeGreaterThanOrEqual(6)
    expect(report.originalityScore).toBeLessThan(40)
    for (const hit of report.clicheHits) {
      expect(hit.rewriteAngle.length).toBeGreaterThan(8)
    }

    const strictReport = checkComplianceAndOriginality(clicheChapter, { strictMode: true })
    expect(strictReport.passed).toBe(false)
  })

  it("5000 字长章扫描耗时严格低于 50ms", () => {
    const longChapter = "山雨欲来风满楼，檐下铜铃微响，账册墨迹未干。".repeat(250)
    const report = checkComplianceAndOriginality(longChapter, { platform: "tomato", genre: "修仙" })
    expect(report.passed).toBe(true)
    expect(report.elapsedMs).toBeLessThan(50)
  })
})
