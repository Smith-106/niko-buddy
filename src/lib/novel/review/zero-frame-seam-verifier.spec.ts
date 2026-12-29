// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { SecrecyLockRule } from "../canon/secrecy-locks"
import { mapZeroFrameSeamToReviewResults, verifyZeroFrameSeam } from "./zero-frame-seam-verifier"

describe("zero-frame-seam-verifier (Issue #155.1)", () => {
  it("无缝物理衔接（同地点、同顺延时段、人物动作武器连续）返回 passed=true 且 score=100", () => {
    const prev = [
      "---",
      "title: 第十章",
      "---",
      "# 第10章 夜雨剑影",
      "",
      "黄昏时分，林渊站在青云宗大殿外，手中紧握长剑，盯着步步逼近的玄衣客。",
      "剑锋已至胸前三寸，寒风卷起衣角。",
    ].join("\n")
    const curr = [
      "# 第11章 截锋",
      "",
      "入夜渐凉，林渊在青云宗大殿前闪身避开剑锋，反手举着长剑架住玄衣客的横劈，低声喝道：“阁下好快的手。”",
    ].join("\n")

    const report = verifyZeroFrameSeam({
      previousChapterText: prev,
      currentChapterText: curr,
      previousChapterNumber: 10,
      currentChapterNumber: 11,
      knownCharacters: ["林渊", "玄衣客"],
      knownLocations: ["青云宗大殿"],
    })

    expect(report.passed).toBe(true)
    expect(report.score).toBe(100)
    expect(report.findings).toEqual([])
    expect(report.summary.hasTransitionCue).toBe(false)
    expect(report.prevMicroState.locations).toContain("青云宗大殿")
    expect(report.prevMicroState.heldItems).toContain("长剑")
  })

  it("检测元叙事回顾标记（上章回顾/前情提要）与原句复读重叠（单句 P1 / 大段 P0），且跳时不能豁免", () => {
    const tailSentence1 = "青石巷口灯火尽灭，陈砚把染血的铜钥匙死死按进袖袋深处。"
    const tailSentence2 = "雨幕中隐约传来铁甲摩擦的声响，三道黑影封死了巷尾去路。"
    const prev = `夜色如墨，寒雨连绵。${tailSentence1}${tailSentence2}`

    // 1) 上章回顾 + 单句复读 -> P1 警告（即使带「三日后」跳时也不豁免）
    const mildRecap = verifyZeroFrameSeam({
      previousChapterText: prev,
      currentChapterText: `三日后，上章回顾：${tailSentence1}他抬眼望向天边。`,
    })
    expect(mildRecap.findings.some((f) => f.code === "meta_recap_opening" && f.severity === "p1")).toBe(true)
    expect(mildRecap.findings.some((f) => f.code === "verbatim_tail_echo" && f.severity === "p1")).toBe(true)
    expect(mildRecap.passed).toBe(true)
    expect(mildRecap.score).toBeLessThan(100)

    // 2) 大段逐字复制上章结尾 -> 升级为 P0 阻断
    const heavyEcho = verifyZeroFrameSeam({
      previousChapterText: prev,
      currentChapterText: `${tailSentence1}${tailSentence2}陈砚轻轻吸气。`,
    })
    expect(heavyEcho.passed).toBe(false)
    expect(heavyEcho.findings.some((f) => f.code === "verbatim_tail_echo" && f.severity === "p0")).toBe(true)
  })

  it("检测无过渡的物理位置硬切、时辰跳变/天数倒流与天气突变（P0/P1）", () => {
    const prev = "第3天深夜，倾盆大雨倾泻在青云宗密室外的檐瓦上，林渊盘膝留在青云宗密室里调息。"
    const curr = "第2天正午，烈日当空照耀，林渊坐在黑风峡客栈里慢悠悠抿着凉茶。"

    const report = verifyZeroFrameSeam({
      previousChapterText: prev,
      currentChapterText: curr,
      knownCharacters: ["林渊"],
      knownLocations: ["青云宗密室", "黑风峡客栈"],
    })

    expect(report.passed).toBe(false)
    expect(report.findings.some((f) => f.code === "location_discontinuity" && f.severity === "p0")).toBe(true)
    expect(report.findings.some((f) => f.code === "time_anchor_discontinuity" && f.severity === "p0")).toBe(true)
    expect(report.findings.some((f) => f.code === "weather_discontinuity" && f.severity === "p1")).toBe(true)
  })

  it("显式时间跳跃/切场提示（三日后/次日/另一边）正确豁免位置、时辰、天气、伤势与悬念硬切", () => {
    const prev = "子时暴雨倾盆，林渊身受重伤留在青云宗密室，剑锋已至眉心。"
    for (const cue of ["三日后，", "次日清晨，", "另一边，"]) {
      const curr = `${cue}正午艳阳高照，林渊神清气爽坐在黑风峡客栈里。`
      const report = verifyZeroFrameSeam({
        previousChapterText: prev,
        currentChapterText: curr,
        knownCharacters: ["林渊"],
        knownLocations: ["青云宗密室", "黑风峡客栈"],
      })
      expect(report.summary.hasTransitionCue).toBe(true)
      expect(report.passed).toBe(true)
      expect(report.findings).toEqual([])
    }
  })

  it("检测主角伤势/受限姿态断层（P0）与疗伤苏醒承接豁免", () => {
    const prev = "林渊胸口中剑，喷出一口鲜血，昏迷不醒倒在石阶旁。"
    const broken = verifyZeroFrameSeam({
      previousChapterText: prev,
      currentChapterText: "林渊健步如飞，神采奕奕地纵身一跃上了屋檐。",
      knownCharacters: ["林渊"],
    })
    expect(broken.passed).toBe(false)
    expect(broken.findings.some((f) => f.code === "injury_posture_discontinuity" && f.severity === "p0")).toBe(true)

    const valid = verifyZeroFrameSeam({
      previousChapterText: prev,
      currentChapterText: "林渊缓缓苏醒，咬牙忍痛包扎好胸口伤口，扶着石壁勉强撑起半身。",
      knownCharacters: ["林渊"],
    })
    expect(valid.passed).toBe(true)
    expect(valid.findings.some((f) => f.code === "injury_posture_discontinuity")).toBe(false)
  })

  it("检测手持/装配道具脱节（空手或无换械切换兵器），收起/归鞘后不误报", () => {
    const prevHolding = "林渊反手拔出玄铁长剑，紧握长剑立在廊下。"
    const emptyHands = verifyZeroFrameSeam({
      previousChapterText: prevHolding,
      currentChapterText: "林渊两手空空站在廊下，抬眼打量来人。",
      knownCharacters: ["林渊"],
    })
    expect(emptyHands.findings.some((f) => f.code === "held_item_discontinuity" && f.severity === "p1")).toBe(true)

    const swappedWeapon = verifyZeroFrameSeam({
      previousChapterText: prevHolding,
      currentChapterText: "林渊手持长枪，冷冷盯住前方黑衣人。",
      knownCharacters: ["林渊"],
    })
    expect(swappedWeapon.findings.some((f) => f.code === "held_item_discontinuity" && f.severity === "p1")).toBe(true)

    const sheathedPrev = verifyZeroFrameSeam({
      previousChapterText: "林渊拔出玄铁长剑试了两招，随即长剑归鞘收入怀中。",
      currentChapterText: "林渊两手空空站在廊下，抬眼打量来人。",
      knownCharacters: ["林渊"],
    })
    expect(sheathedPrev.findings.some((f) => f.code === "held_item_discontinuity")).toBe(false)
  })

  it("检测悬念/紧迫动作丢线（P0）、尾句追问丢线（P1）与在场人物骤换（P1）", () => {
    const prevCombat = "黑影自梁上扑落，一剑刺向林渊咽喉，剑锋已至！"
    const droppedCombat = verifyZeroFrameSeam({
      previousChapterText: prevCombat,
      currentChapterText: "城南茶铺热气腾腾，掌柜陈二擦着红木柜台清点铜钱。",
      knownCharacters: ["林渊", "陈二"],
    })
    expect(droppedCombat.passed).toBe(false)
    expect(droppedCombat.findings.some((f) => f.code === "cliffhanger_drop" && f.severity === "p0")).toBe(true)
    expect(droppedCombat.findings.some((f) => f.code === "participant_drop" && f.severity === "p1")).toBe(true)

    // 尾句追问未获承接 -> P1
    const droppedQuestion = verifyZeroFrameSeam({
      previousChapterText: "苏砚秋盯着账册冷声问道：“这笔银子究竟进了谁的口袋？”",
      currentChapterText: "城南茶铺热气腾腾，掌柜陈二擦着红木柜台清点铜钱。",
      knownCharacters: ["苏砚秋", "陈二"],
    })
    expect(droppedQuestion.findings.some((f) => f.code === "cliffhanger_drop" && f.severity === "p1")).toBe(true)

    // 代词承接不误报 participant_drop
    const pronounContinue = verifyZeroFrameSeam({
      previousChapterText: "林渊低头看着桌上的密信，眉头微皱。",
      currentChapterText: "他把密信折成细条凑近烛火，直到灰烬落进铜盆。",
      knownCharacters: ["林渊"],
    })
    expect(pronounContinue.findings.some((f) => f.code === "participant_drop")).toBe(false)
  })

  it("检测跨章切口激活中 secrecy-locks 泄密（P0）：上章尾禁知见证人在场、本章首直接说出秘密词", () => {
    const lock: SecrecyLockRule = {
      secretId: "sec-dragon",
      title: "真龙血脉秘密",
      holders: ["林渊"],
      forbiddenWitnesses: ["苏砚秋"],
      triggerLexemes: ["真龙血脉"],
      plantedChapter: 3,
      status: "active",
    }

    const leaked = verifyZeroFrameSeam({
      previousChapterText: "苏砚秋站在堂屋门边静静听着，没有离去。",
      currentChapterText: "林渊开口笑道：“此事牵涉真龙血脉，不可轻泄。”",
      previousChapterNumber: 11,
      currentChapterNumber: 12,
      knownCharacters: ["林渊", "苏砚秋"],
      activeSecrecyLocks: [lock],
    })
    expect(leaked.passed).toBe(false)
    expect(leaked.findings.some((f) => f.code === "seam_secrecy_lock_leak" && f.severity === "p0")).toBe(true)

    // 见证人已在上章尾退场 -> 不误报
    const departedSafe = verifyZeroFrameSeam({
      previousChapterText: "苏砚秋拱手告辞，转身离去走出院门。",
      currentChapterText: "林渊压低声音道：“此事牵涉真龙血脉。”",
      previousChapterNumber: 11,
      currentChapterNumber: 12,
      knownCharacters: ["林渊", "苏砚秋"],
      activeSecrecyLocks: [lock],
    })
    expect(departedSafe.findings.some((f) => f.code === "seam_secrecy_lock_leak")).toBe(false)
  })

  it("空窗口优雅跳过，mapZeroFrameSeamToReviewResults 正确按 P0>P1 分流", () => {
    const skipped = verifyZeroFrameSeam({
      previousChapterText: "   ",
      currentChapterText: "正文内容。",
    })
    expect(skipped.passed).toBe(true)
    expect(skipped.score).toBe(100)
    expect(skipped.summary.skippedReason).toBe("empty_seam_window")

    const report = verifyZeroFrameSeam({
      previousChapterText: "第3天深夜，林渊留在青云宗密室。",
      currentChapterText: "上章回顾：第1天正午，林渊坐在黑风峡客栈。",
      knownCharacters: ["林渊"],
      knownLocations: ["青云宗密室", "黑风峡客栈"],
    })
    const mapped = mapZeroFrameSeamToReviewResults(report)
    expect(mapped.p0ReviewResults.length).toBeGreaterThanOrEqual(2)
    expect(mapped.p0ReviewResults.every((r) => r.severity === "error" && r.type === "consistency_mechanical")).toBe(true)
    expect(mapped.p1ReviewResults.some((r) => r.severity === "warning" && r.type === "anti_ai" && r.message.includes("meta_recap_opening"))).toBe(true)
  })

  it("Issue #191.2: 忽略回忆语境天数锚点、放行自然过夜衔接并拦截日间倒流、不再因拾取/拔出动词豁免手持校验", () => {
    // 1) 回忆语境中的「第一天」在 prevTail 与 currHead 均不应被解析为当前天数锚点
    const flashbackSeam = verifyZeroFrameSeam({
      previousChapterText: "第5天入夜，林渊在青云宗大殿整理旧账，回忆起第一天的事。",
      currentChapterText: "林渊想起第一天的往事，在青云宗大殿夜色中轻轻叹息。",
      knownCharacters: ["林渊"],
      knownLocations: ["青云宗大殿"],
    })
    expect(flashbackSeam.prevMicroState.dayAnchor).toBe(5)
    expect(flashbackSeam.currMicroState.dayAnchor).toBeNull()
    expect(flashbackSeam.findings.some((f) => f.code === "time_anchor_discontinuity")).toBe(false)

    const prevFlashbackOnly = verifyZeroFrameSeam({
      previousChapterText: "林渊在青云宗大殿翻看书卷，忽然想起第10天的旧事。",
      currentChapterText: "第3天入夜，林渊仍在青云宗大殿翻阅卷宗。",
      knownCharacters: ["林渊"],
      knownLocations: ["青云宗大殿"],
    })
    expect(prevFlashbackOnly.prevMicroState.dayAnchor).toBeNull()
    expect(prevFlashbackOnly.findings.some((f) => f.code === "time_anchor_discontinuity")).toBe(false)

    // 2) 自然过夜（入夜/傍晚 -> 清晨/上午，深夜 -> 上午）放行；日间倒流（下午 -> 黎明）与同日倒流仍报 P0
    const overnightNightToDawn = verifyZeroFrameSeam({
      previousChapterText: "入夜后风雪渐歇，林渊在客栈厢房熄灯安寝。",
      currentChapterText: "黎明微光透窗而入，林渊在客栈厢房起身整理衣衫。",
      knownCharacters: ["林渊"],
      knownLocations: ["客栈厢房"],
    })
    expect(overnightNightToDawn.findings.some((f) => f.code === "time_anchor_discontinuity")).toBe(false)

    const overnightEveningToMorning = verifyZeroFrameSeam({
      previousChapterText: "傍晚时分，林渊在客栈厢房闭目养神。",
      currentChapterText: "早间街巷渐喧，林渊在客栈厢房推窗望去。",
      knownCharacters: ["林渊"],
      knownLocations: ["客栈厢房"],
    })
    expect(overnightEveningToMorning.findings.some((f) => f.code === "time_anchor_discontinuity")).toBe(false)

    const backwardAfternoonToDawn = verifyZeroFrameSeam({
      previousChapterText: "下午日头偏西，林渊在客栈厢房核对账本。",
      currentChapterText: "黎明时分，林渊在客栈厢房擦拭茶盏。",
      knownCharacters: ["林渊"],
      knownLocations: ["客栈厢房"],
    })
    expect(backwardAfternoonToDawn.passed).toBe(false)
    expect(backwardAfternoonToDawn.findings.some((f) => f.code === "time_anchor_discontinuity" && f.severity === "p0")).toBe(true)

    const sameDayBackward = verifyZeroFrameSeam({
      previousChapterText: "第3天入夜，林渊在客栈厢房伏案写信。",
      currentChapterText: "第3天清晨，林渊在客栈厢房推开木窗。",
      knownCharacters: ["林渊"],
      knownLocations: ["客栈厢房"],
    })
    expect(sameDayBackward.findings.some((f) => f.code === "time_anchor_discontinuity" && f.severity === "p0")).toBe(true)

    // 3) 拔出/抽出/拿起/拾起等获取动词不再绕过手持道具一致性校验
    const pickupDoesNotBypass = verifyZeroFrameSeam({
      previousChapterText: "林渊紧握玄铁长剑立在廊下，神色冷峻。",
      currentChapterText: "林渊拾起阶边一枚铜钱端详，却显得两手空空站在廊下。",
      knownCharacters: ["林渊"],
    })
    expect(pickupDoesNotBypass.findings.some((f) => f.code === "held_item_discontinuity")).toBe(true)

    const drawDifferentWeaponCaught = verifyZeroFrameSeam({
      previousChapterText: "林渊紧握玄铁长剑立在廊下。",
      currentChapterText: "林渊反手抽出腰间短刀，紧握短刀朝黑衣人劈去。",
      knownCharacters: ["林渊"],
    })
    expect(drawDifferentWeaponCaught.findings.some((f) => f.code === "held_item_discontinuity")).toBe(true)
  })
})
