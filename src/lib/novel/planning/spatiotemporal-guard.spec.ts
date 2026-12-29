// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import * as fsCommands from "@/commands/fs"
import * as draftManager from "../chapter/draft-manager"
import {
  checkProjectSpatiotemporalContinuity,
  evaluateSpatiotemporalContinuity,
} from "./spatiotemporal-guard"
import { createEmptyWorldTopologyStore, type WorldTopologyStore } from "./world-topology"

function buildSampleTopology(): WorldTopologyStore {
  return {
    ...createEmptyWorldTopologyStore("2026-12-29T00:00:00Z"),
    locations: [
      { id: "peak", name: "青云峰", aliases: ["主峰"] },
      { id: "valley", name: "黑风谷", aliases: ["幽谷"] },
      { id: "capital", name: "京城", aliases: ["神都"] },
    ],
    routes: [
      { from: "peak", to: "valley", travelHours: 6, mode: "foot", bidirectional: true },
      { from: "valley", to: "capital", travelHours: 18, mode: "horse", bidirectional: true },
    ],
    injuryDebuffs: [
      {
        id: "inj-zhou-arm",
        character: "周守业",
        condition: "左臂断骨重伤",
        startChapter: 62,
        minRecoveryHours: 72,
        minRecoveryChapters: 3,
        movementMultiplier: 2.0,
        combatPenalty: 0.7,
      },
    ],
  }
}

describe("spatiotemporal-guard", () => {
  it("catches the live Ch.62->Ch.63 shichen regression (第八日午初 -> 第八日巳初过半)", () => {
    const topology = buildSampleTopology()
    const content = [
      "---",
      "chapter: 63",
      "---",
      "第八日巳初过半，周守业在青云峰点检账簿。",
      "巳末时分，管事送来密信。",
      "正午已过，午末众人散去。",
    ].join("\n")

    // 第八日午初 = (8 - 1) * 24 + 12 = 180h
    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 63,
      content,
      topology,
      previousCharacterLocations: { 周守业: "青云峰" },
      previousTimestampHours: 7 * 24 + 12,
    })

    expect(report.passed).toBe(false)
    const reg = report.issues.find((i) => i.code === "timeline_regression")
    expect(reg).toBeDefined()
    expect(reg?.severity).toBe("p0")
    expect(reg?.line).toBe(4)
  })

  it("exempts flashback passages from timeline regression", () => {
    const topology = buildSampleTopology()
    const content = [
      "第八日午末，苏砚秋立于青云峰檐下。",
      "她不由回忆起昨夜寅时的惊变，那时风雪正急。",
      "收回思绪，未时三刻已至，她转身步入正厅。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 63,
      content,
      topology,
      previousTimestampHours: 7 * 24 + 12,
    })

    expect(report.issues.filter((i) => i.code === "timeline_regression")).toHaveLength(0)
    expect(report.passed).toBe(true)
  })

  it("allows natural midnight wrap from 亥时 to 子夜 without false regression", () => {
    const topology = buildSampleTopology()
    const content = [
      "亥时刚过，青云峰灯火渐熄。",
      "子夜时分，更夫敲响三更鼓。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 10,
      content,
      topology,
    })

    expect(report.passed).toBe(true)
    expect(report.issues).toHaveLength(0)
    expect(report.inferredTimeline.endHours).toBeGreaterThan(report.inferredTimeline.startHours)
  })
})

describe("spatiotemporal-guard travel & injury continuity", () => {
  it("flags impossible_teleport when travel hours exceed available elapsed time (including injury multiplier)", () => {
    const topology = buildSampleTopology()
    // 正常青云峰->黑风谷 6h；周守业重伤倍率 2x => 需 12h；此处仅过 4h（辰初 8h -> 午初 12h）
    const content = [
      "辰初，周守业尚在青云峰议事。",
      "午初，周守业已抵达黑风谷口查验盐引。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 63,
      content,
      topology,
      previousCharacterLocations: { 周守业: "青云峰" },
    })

    expect(report.passed).toBe(false)
    const tp = report.issues.find((i) => i.code === "impossible_teleport")
    expect(tp).toBeDefined()
    expect(tp?.severity).toBe("p0")
    expect(tp?.character).toBe("周守业")
    expect(tp?.requiredHours).toBe(12)
    expect(tp?.availableHours).toBe(4)
  })

  it("passes travel when multi-day time jump covers required hours and ignores remote mentions", () => {
    const topology = buildSampleTopology()
    const content = [
      "清晨，林渊在青云峰听说黑风谷突发水患。",
      "次日黄昏，林渊骑马赶到黑风谷。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 63,
      content,
      topology,
      previousCharacterLocations: { 林渊: "青云峰" },
    })

    expect(report.passed).toBe(true)
    expect(report.issues).toHaveLength(0)
    expect(report.inferredTimeline.finalCharacterLocations["林渊"]).toBe("黑风谷")
  })

  it("flags premature_injury_recovery for unexplained intense combat and exempts mitigated exertion", () => {
    const topology = buildSampleTopology()
    const badReport = evaluateSpatiotemporalContinuity({
      chapterNumber: 63,
      content: "辰时，周守业在青云峰与刺客全力出手激战百余回合，生龙活虎。",
      topology,
      previousCharacterLocations: { 周守业: "青云峰" },
    })
    expect(badReport.passed).toBe(false)
    expect(badReport.issues.some((i) => i.code === "premature_injury_recovery" && i.severity === "p0")).toBe(true)

    const mitigatedReport = evaluateSpatiotemporalContinuity({
      chapterNumber: 63,
      content: "辰时，周守业强忍剧痛带伤勉强支撑，与刺客激战数合便伤口崩裂退走。",
      topology,
      previousCharacterLocations: { 周守业: "青云峰" },
    })
    expect(mitigatedReport.issues.filter((i) => i.code === "premature_injury_recovery")).toHaveLength(0)
    expect(mitigatedReport.passed).toBe(true)
  })

  it("runs well under 80ms SLA on a 6,000-character chapter", () => {
    const topology = buildSampleTopology()
    const filler = "辰时微风拂过青云峰石阶，众弟子整理典籍与账册，神色肃穆，各有筹谋。".repeat(180)
    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 20,
      content: `${filler}\n午时众人用膳。\n黄昏落日熔金。`,
      topology,
      previousCharacterLocations: { 林渊: "青云峰" },
    })

    expect(report.passed).toBe(true)
    expect(report.elapsedMs).toBeLessThan(80)
  })

  it("Issue #151: checkProjectSpatiotemporalContinuity skips cleanly when chapterNumber is absent and auto-derives prior chapter context", async () => {
    const topology = buildSampleTopology()

    // 1) 缺少 chapterNumber 时优雅跳过，不强填 ?? 1
    const skipped = await checkProjectSpatiotemporalContinuity("/tmp/st-book", {
      content: "辰初，周守业在青云峰与刺客全力出手激战百余回合。",
      topology,
    })
    expect(skipped.skipped).toBe(true)
    expect(skipped.chapterNumber).toBeNull()
    expect(skipped.passed).toBe(true)
    expect(skipped.issues).toEqual([])

    // 2) 自动从前章正文 + character-states 推导 previousCharacterLocations 与 previousTimestampHours
    const readSpy = vi.spyOn(fsCommands, "readFile").mockImplementation(async (path: string) => {
      if (path.endsWith(".novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            {
              characterName: "林渊",
              currentLocation: "青云峰",
              status: "正常",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 11,
              lastUpdatedAt: "2026-12-29T00:00:00Z",
            },
          ],
          lastUpdated: "2026-12-29T00:00:00Z",
        })
      }
      if (path.includes("第11章")) {
        return "第八日午初，林渊在青云峰点检账册。"
      }
      throw new Error(`ENOENT: ${path}`)
    })
    const listSpy = vi.spyOn(fsCommands, "listDirectory").mockImplementation(async (dir: string) => {
      if (dir.endsWith("/QM/chapters")) {
        return [{ name: "第11章.md", path: "/tmp/st-book/QM/chapters/第11章.md", is_dir: false }]
      }
      throw new Error(`ENOENT: ${dir}`)
    })

    try {
      const report = await checkProjectSpatiotemporalContinuity("/tmp/st-book", {
        chapterNumber: 12,
        content: "第八日巳初过半，林渊已出现在黑风谷大殿。",
        topology,
      })
      expect(report.passed).toBe(false)
      expect(report.issues.some((i) => i.code === "timeline_regression")).toBe(true)
      expect(report.issues.some((i) => i.code === "impossible_teleport" && i.character === "林渊")).toBe(true)
    } finally {
      readSpy.mockRestore()
      listSpy.mockRestore()
    }
  })

  it("Issue #184 F-01: same-line day-advance + early clock (次日黎明 / 翌日寅时) does not self-bomb", () => {
    const topology = buildSampleTopology()
    const content = [
      "清晨，林渊在青云峰点检卷宗。",
      "次日黎明，林渊启程下山。",
      "翌日寅时，他再度起身巡查营地。",
      "三日后，众人安返主峰。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 15,
      content,
      topology,
      previousCharacterLocations: { 林渊: "青云峰" },
    })

    expect(report.passed).toBe(true)
    expect(report.issues.filter((i) => i.code === "timeline_regression")).toHaveLength(0)
    // day 0 (6.5) -> day 1 (24+5=29) -> day 2 (48+4.5=52.5) -> day 5 default (120+6.5=126.5)
    expect(report.inferredTimeline.endHours).toBe(126.5)
  })

  it("Issue #184 F-01: allows cross-chapter late-night to early-morning natural rollover while catching mid-day/explicit-day regressions", () => {
    const topology = buildSampleTopology()

    // 1) 上章深夜 (22.5h) -> 本章清晨 (6.5h) 自然跨夜滚动至次日，不误报 P0
    const overnight = evaluateSpatiotemporalContinuity({
      chapterNumber: 16,
      content: "清晨，微风拂过青云峰石阶。\n正午，众人于偏殿用膳。",
      topology,
      previousTimestampHours: 22.5,
    })
    expect(overnight.passed).toBe(true)
    expect(overnight.issues).toHaveLength(0)
    expect(overnight.inferredTimeline.endHours).toBe(24 + 13)

    // 2) 上章入夜 (20.0h) -> 本章黎明 (5.0h) 自然跨夜
    const duskToDawn = evaluateSpatiotemporalContinuity({
      chapterNumber: 17,
      content: "黎明破晓，周守业推窗望向山岚。",
      topology,
      previousTimestampHours: 7 * 24 + 20,
    })
    expect(duskToDawn.passed).toBe(true)
    expect(duskToDawn.inferredTimeline.endHours).toBe(8 * 24 + 5)

    // 3) 同章日间倒流 (申初 16h -> 辰正 9h) 仍须精确捕获 P0
    const middayRegression = evaluateSpatiotemporalContinuity({
      chapterNumber: 18,
      content: "申初，周守业在青云峰议事。\n辰正，周守业重新翻看早间账簿。",
      topology,
    })
    expect(middayRegression.passed).toBe(false)
    expect(middayRegression.issues.some((i) => i.code === "timeline_regression" && i.severity === "p0")).toBe(true)

    // 4) 显式同日序数回退 (第八日深夜 -> 第八日清晨) 仍须捕获 P0
    const explicitSameDayRegression = evaluateSpatiotemporalContinuity({
      chapterNumber: 19,
      content: "第八日清晨，周守业步入正堂。",
      topology,
      previousTimestampHours: 7 * 24 + 22.5,
    })
    expect(explicitSameDayRegression.passed).toBe(false)
    expect(explicitSameDayRegression.issues.some((i) => i.code === "timeline_regression" && i.severity === "p0")).toBe(true)
  })

  it("Issue #184 F-01: checkProjectSpatiotemporalContinuity infers chapterNumber from draftId without overwriting caller content", async () => {
    const topology = buildSampleTopology()
    const draftSpy = vi.spyOn(draftManager, "readChapterDraftById").mockResolvedValue({
      id: "draft_ch63",
      chapterName: "第63章 暗涌",
      content: "辰时，众人平静商议，无任何冲突。",
      createdAt: 1,
      status: "draft",
    })
    const readSpy = vi.spyOn(fsCommands, "readFile").mockRejectedValue(new Error("ENOENT"))
    const listSpy = vi.spyOn(fsCommands, "listDirectory").mockRejectedValue(new Error("ENOENT"))

    try {
      const report = await checkProjectSpatiotemporalContinuity("/tmp/st-book", {
        draftId: "draft_ch63",
        content: "辰时，周守业在青云峰与刺客全力出手激战百余回合，生龙活虎。",
        topology,
        previousCharacterLocations: { 周守业: "青云峰" },
      })
      expect(report.skipped).toBeUndefined()
      expect(report.chapterNumber).toBe(63)
      expect(report.draftId).toBe("draft_ch63")
      expect(report.passed).toBe(false)
      expect(report.issues.some((i) => i.code === "premature_injury_recovery" && i.severity === "p0")).toBe(true)
    } finally {
      draftSpy.mockRestore()
      readSpy.mockRestore()
      listSpy.mockRestore()
    }
  })
})
