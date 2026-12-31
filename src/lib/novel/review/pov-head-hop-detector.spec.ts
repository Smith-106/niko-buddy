// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  POV_HEAD_HOP_SCAN_NOTICE,
  POV_MENTAL_VERB_CATALOG,
  detectPovHeadHopping,
  splitScenesForPovCheck,
} from "./pov-head-hop-detector"

describe("pov-head-hop-detector (#199.4 场景级第三人称有限视角防头跳检测器)", () => {
  it("独立轻量场景切分支持 --- / *** / 双空行并保留精确 1-based 行号（兼容 YAML frontmatter）", () => {
    const text = [
      "---",
      "chapter: 12",
      "title: 雨夜密信",
      "---",
      "林青推开书房木门，窗外雨声骤紧。",
      "他心想这封信来得蹊跷。",
      "---",
      "苏婉独自立在回廊尽头。",
      "***",
      "陈默把玩着袖中铜符。",
      "",
      "",
      "沈墨站在码头石阶下听潮。",
    ].join("\n")

    const scenes = splitScenesForPovCheck(text)
    expect(scenes).toHaveLength(4)
    expect(scenes[0]).toMatchObject({ sceneIndex: 1, startLine: 5, endLine: 6 })
    expect(scenes[1]).toMatchObject({ sceneIndex: 2, startLine: 8, endLine: 8, delimiter: "---" })
    expect(scenes[2]).toMatchObject({ sceneIndex: 3, startLine: 10, endLine: 10, delimiter: "***" })
    expect(scenes[3]).toMatchObject({
      sceneIndex: 4,
      startLine: 13,
      endLine: 13,
      delimiter: "blank-lines",
    })
  })

  it("视点角色自身及别名心理描写全部放行，不产生误报", () => {
    const text = [
      "林青站在廊下，心想今晚这场局恐怕不易收场。",
      "阿青暗自庆幸早早把账册转移到了后院地窖。",
      "林师兄心头一凛，又思忖片刻，终究按捺住没有拔剑。",
    ].join("\n")

    const report = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉"],
      characterAliases: {
        林青: ["阿青", "林师兄"],
      },
    })

    expect(report.totalFindings).toBe(0)
    expect(report.findings).toEqual([])
    expect(report.scenes[0]?.povCharacter).toBe("林青")
    expect(report.scenes[0]?.povSource).toBe("explicit")
    expect(report.scanNotice).toBe(POV_HEAD_HOP_SCAN_NOTICE)
  })

  it("精准检出非视点角色越界心理动词，返回行号、摘录、置信度与人工复核标识", () => {
    const text = [
      "林青将茶盏轻轻搁在案几上，目光不动声色地扫过对面。",
      "苏婉面上含笑，心下却暗自庆幸刚才没把密笺掉出来。",
      "陈默端起酒杯抿了一口，心中暗想林青怕是早已起疑。",
      "沈墨闻言心头一凛，暗忖今日这趟酒宴怕是鸿门宴。",
    ].join("\n")

    const report = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉", "陈默", "沈墨"],
    })

    expect(report.totalFindings).toBe(3)
    expect(report.p1Count).toBe(3)
    expect(report.p2Count).toBe(0)

    expect(report.findings[0]).toMatchObject({
      sceneIndex: 1,
      lineNumber: 2,
      severity: "P1",
      confidence: "high",
      activePovCharacter: "林青",
      intrudingCharacter: "苏婉",
      matchedMentalVerb: "暗自庆幸",
      requiresManualReview: true,
      scanNotice: "词面规则扫描，需人工复核",
    })
    expect(report.findings[0]?.excerpt).toContain("暗自庆幸")

    expect(report.findings[1]).toMatchObject({
      lineNumber: 3,
      intrudingCharacter: "陈默",
      matchedMentalVerb: "心中暗想",
      requiresManualReview: true,
    })

    expect(report.findings[2]).toMatchObject({
      lineNumber: 4,
      intrudingCharacter: "沈墨",
      matchedMentalVerb: "心头一凛",
      requiresManualReview: true,
    })
  })

  it("严格排除中文全角引号、直角引号与英文双引号内台词，不将对话误报为心理越界", () => {
    const text = [
      "林青靠在门框上，听着屋里几人争论。",
      "“苏婉此刻心里一定暗自庆幸，心想总算把黑锅甩出去了！”周明冷笑道。",
      "「陈默嘴上不说，其实心头一凛、暗忖大事不妙。」旁人低声议论。",
      '林青摆了摆手："沈墨肯定心中暗道这笔买卖稳赚不赔。"',
      "“我没事。”苏婉嘴上笑着，暗道总算瞒混过去了。",
    ].join("\n")

    const report = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉", "周明", "陈默", "沈墨"],
    })

    // 前三句中的心理动词均在直接引语内部，必须零误报；
    // 只有第 5 行引号之外的叙述句「苏婉……暗道」才属于真正头跳。
    expect(report.totalFindings).toBe(1)
    expect(report.findings[0]).toMatchObject({
      lineNumber: 5,
      intrudingCharacter: "苏婉",
      matchedMentalVerb: "暗道",
    })
  })

  it("放行视点角色外部推测（似乎/仿佛）与视点认知引导句，减少误报", () => {
    const text = [
      "林青盯着对面的神色，只见苏婉似乎暗自松了口气。",
      "林青心想陈默这会儿肯定在暗自庆幸逃过一劫。",
      "周明面色沉静，仿佛正在思忖下一步退路。",
    ].join("\n")

    const report = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉", "陈默", "周明"],
    })

    expect(report.totalFindings).toBe(0)
  })

  it("支持场景切分重置视点（首段自动推断新场景 POV），并可按需关闭重置或覆写单场景 POV", () => {
    const text = [
      "林青握紧佩剑，心想城门今夜必定戒严。",
      "苏婉低头倒茶，暗自庆幸密信已提前送出。",
      "---",
      "苏婉回到西厢房，心下终于松了弦，暗忖明日便可启程。",
      "陈默隔窗望来，心头一凛，暗道这女子绝非善茬。",
    ].join("\n")

    // 默认 resetPovOnSceneBreak=true：场景 1 视点=林青，场景 2 重置并由首段推断为苏婉
    const resetReport = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉", "陈默"],
    })

    expect(resetReport.sceneCount).toBe(2)
    expect(resetReport.scenes[0]).toMatchObject({ povCharacter: "林青", povSource: "explicit" })
    expect(resetReport.scenes[1]).toMatchObject({ povCharacter: "苏婉", povSource: "inferred" })
    expect(resetReport.totalFindings).toBe(2)
    expect(resetReport.findings[0]).toMatchObject({
      sceneIndex: 1,
      lineNumber: 2,
      activePovCharacter: "林青",
      intrudingCharacter: "苏婉",
    })
    expect(resetReport.findings[1]).toMatchObject({
      sceneIndex: 2,
      lineNumber: 5,
      activePovCharacter: "苏婉",
      intrudingCharacter: "陈默",
    })

    // 若关闭 resetPovOnSceneBreak：整章维持林青视角，场景 2 中苏婉与陈默均触发告警
    const lockedReport = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉", "陈默"],
      resetPovOnSceneBreak: false,
    })
    expect(lockedReport.scenes[1]).toMatchObject({ povCharacter: "林青", povSource: "explicit" })
    expect(lockedReport.totalFindings).toBe(3)

    // 显式场景覆写优先生效
    const overrideReport = detectPovHeadHopping(text, {
      povCharacter: "林青",
      scenePovOverrides: { 2: "陈默" },
      knownCharacters: ["林青", "苏婉", "陈默"],
    })
    expect(overrideReport.scenes[1]).toMatchObject({
      povCharacter: "陈默",
      povSource: "scene_override",
    })
    expect(overrideReport.findings[1]).toMatchObject({
      sceneIndex: 2,
      activePovCharacter: "陈默",
      intrudingCharacter: "苏婉",
    })
  })

  it("未传 knownCharacters 与 povCharacter 时可通过首段推断与启发式姓名识别头跳", () => {
    const text = [
      "林青推门进屋，环顾四周。",
      "苏婉微低着头，心头一凛，意识到计划已然败露。",
    ].join("\n")

    const report = detectPovHeadHopping(text)
    expect(report.scenes[0]?.povCharacter).toBe("林青")
    expect(report.scenes[0]?.povSource).toBe("inferred")
    expect(report.totalFindings).toBe(1)
    expect(report.findings[0]?.intrudingCharacter).toBe("苏婉")
  })

  it("严守 P0 > P1 > P2 门控优先级契约与只读属性（绝不产出 P0、不阻塞保存、不改写正文）", () => {
    const text = [
      "林青注视着沙盘。",
      "苏婉暗自庆幸计划顺利。",
      "陈默忽然明白其中玄机。",
    ].join("\n")

    const report = detectPovHeadHopping(text, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉", "陈默"],
    })

    expect(POV_MENTAL_VERB_CATALOG.length).toBeGreaterThan(20)
    expect(report.gatePolicy).toEqual({
      priority: "P1",
      allowedSeverities: ["P1", "P2"],
      overridesConsistencyP0: false,
      blocksSave: false,
      mutatesText: false,
      readOnly: true,
      deterministic: true,
      zeroLlm: true,
      manualReviewRequired: true,
      scanNotice: "词面规则扫描，需人工复核",
    })
    expect(report.p1Count).toBe(1)
    expect(report.p2Count).toBe(1)
    for (const finding of report.findings) {
      expect(["P1", "P2"]).toContain(finding.severity)
      expect(finding.requiresManualReview).toBe(true)
      expect(finding.scanNotice).toBe("词面规则扫描，需人工复核")
    }
  })

  it("静态导入隔离核查：绝不导入 secrecy-locks.ts、canon/** 或 cast-pov-balance.ts", () => {
    const detectorSource = readFileSync(
      resolve(__dirname, "./pov-head-hop-detector.ts"),
      "utf8",
    )
    const importLines = detectorSource
      .split(/\r?\n/)
      .filter((line) => /^\s*(?:import|export)\s+.*\s+from\s+/.test(line))
      .join("\n")

    expect(importLines).not.toMatch(/secrecy-locks/)
    expect(importLines).not.toMatch(/canon\//)
    expect(importLines).not.toMatch(/cast-pov-balance/)
  })

  it("Issue #209-6: filters natural objects, architecture, classifier phrases, and noun 暗道 without false P1 head-hops", () => {
    const text = [
      "林青立于庭院之中，抬头望见明月高悬，心中暗惊。",
      "高墙之外传来急促马蹄声，石壁后忽然露出一道暗道，幽深漆黑。",
      "林青顺着暗道入口缓步而下，暗自警觉四周动静。",
      "一座高墙隔开了前院，一轮明月洒在青石台阶上，林青心头一沉。",
    ].join("\n")

    // 即使未传入 knownCharacters，也不应把明月/高墙/石壁/一道暗道误判为入侵角色
    const heuristicReport = detectPovHeadHopping(text)
    expect(heuristicReport.totalFindings).toBe(0)
    expect(heuristicReport.detectedCharacters).not.toContain("明月")
    expect(heuristicReport.detectedCharacters).not.toContain("高墙")
    expect(heuristicReport.detectedCharacters).not.toContain("石壁")
    expect(heuristicReport.detectedCharacters).not.toContain("一道暗道")

    // 传入显式 knownCharacters 时，更优先严格信任角色表，真实非视点角色仍能精确检出
    const withIntruder = `${text}\n苏婉躲在暗处，暗自庆幸林青尚未发现机关。`
    const rosterReport = detectPovHeadHopping(withIntruder, {
      povCharacter: "林青",
      knownCharacters: ["林青", "苏婉"],
    })
    expect(rosterReport.totalFindings).toBe(1)
    expect(rosterReport.findings[0]).toMatchObject({
      intrudingCharacter: "苏婉",
      matchedMentalVerb: "暗自庆幸",
      severity: "P1",
    })
  })
})
