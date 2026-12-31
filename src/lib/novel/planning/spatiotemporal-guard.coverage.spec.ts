// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import * as fsCommands from "@/commands/fs"
import { logger } from "@/lib/utils"
import * as draftManager from "../chapter/draft-manager"
import {
  checkProjectSpatiotemporalContinuity,
  evaluateSpatiotemporalContinuity,
} from "./spatiotemporal-guard"
import * as worldTopology from "./world-topology"
import { createEmptyWorldTopologyStore, type WorldTopologyStore } from "./world-topology"

function buildCoverageTopology(overrides?: Partial<WorldTopologyStore>): WorldTopologyStore {
  return {
    ...createEmptyWorldTopologyStore("2026-12-31T00:00:00Z"),
    locations: [
      { id: "peak", name: "青云峰", aliases: ["主峰", "峰"] }, // 单字别名「峰」应被忽略
      { id: "valley", name: "黑风谷", aliases: ["幽谷"] },
      { id: "island", name: "孤悬岛", aliases: ["海外孤岛"] }, // 无路径可达
      { id: "town", name: "落霞镇" }, // 无 aliases 字段覆盖 ?? []
    ],
    routes: [
      { from: "peak", to: "valley", travelHours: 6, mode: "foot", bidirectional: true },
    ],
    injuryDebuffs: [
      {
        id: "inj-mild",
        character: "苏砚秋",
        condition: "肩部皮外轻伤",
        startChapter: 10,
        minRecoveryHours: 24,
        movementMultiplier: 1.5,
        combatPenalty: 0.2,
      },
      {
        id: "inj-resolved",
        character: "苏砚秋",
        condition: "旧伤已愈",
        startChapter: 5,
        resolvedChapter: 10,
        minRecoveryHours: 100,
        movementMultiplier: 3.0,
      },
      {
        id: "inj-future",
        character: "苏砚秋",
        condition: "未来伤势",
        startChapter: 20,
        minRecoveryHours: 48,
        movementMultiplier: 3.0,
      },
      {
        id: "inj-severe-hours",
        character: "林渊",
        condition: "肺腑受创",
        startChapter: 10,
        minRecoveryHours: 30,
        movementMultiplier: 2.0,
        combatPenalty: 0.6,
      },
      {
        id: "inj-extra-mult",
        character: "林渊",
        condition: "腿部扭伤",
        startChapter: 10,
        minRecoveryHours: 30,
        movementMultiplier: 2.5,
      },
      {
        id: "inj-no-mult",
        character: "林渊",
        condition: "轻度脱力",
        startChapter: 10,
        minRecoveryHours: 30,
      },
      {
        id: "inj-blank-char",
        character: "   ",
        condition: "重伤",
        startChapter: 1,
        minRecoveryHours: 72,
      },
    ],
    ...overrides,
  }
}

describe("spatiotemporal-guard coverage: chinese numerals, frontmatter, quotes & shichen boundaries", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("parses Arabic, tens, hundreds, thousands, invalid/zero numerals and all relative jumps", () => {
    const topology = buildCoverageTopology()
    const content = [
      "---",
      "chapter: 1", // 未闭合 frontmatter -> lineOffset = 0，首行不会吞掉正文
      "第一日清晨，林渊起身。",
      "过了半个时辰后，天色渐明。",
      "二个时辰后，众人出发。",
      "3小时后，行至山腰。",
      "过了二日后，稍作休整。",
      "过了二十三日后，抵达驿站。",
      "半个月后，风雪初停。",
      "1个月后，春暖花开。",
      "第百日辰初，云开雾散。",
      "第二百五日午正，重回山门。",
      "第千日未初，再聚大殿。",
      "第一千日申尾，尘埃落定。",
      // 含「万」的不可解析序数词应安全忽略，不崩溃也不改日偏移
      "第万日皆为虚指，十日后复行。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 1,
      content: `\uFEFF${content}`,
      topology,
    })

    expect(report.passed).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "半个时辰后")).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "二个时辰后")).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "3小时后")).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "过了二日后")).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "半月后")).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "1个月后")).toBe(true)
    // 第 1000 日申尾 = 999 * 24 + 16 + 1.75，再 +10 日(默认 6.5h) = 1009 * 24 + 6.5
    expect(report.inferredTimeline.endHours).toBe(1009 * 24 + 6.5)
  })

  it("handles nested quotes, continued-paragraph quotes, straight quotes, 8-line runaway quote reset, and scene dividers", () => {
    const topology = buildCoverageTopology()
    const content = [
      "正午，众人议事。",
      // 嵌套不同引号 + 直双引号 + 续段重复开引号 + 引号内空格
      "掌柜说道：“他曾提及「清晨 出发」与『黎明抵达』，",
      "“还说\"上午会回来\"。”说完合上账册。",
      // 同行非行首重复开引号（嵌套压栈，两个闭引号才出栈）
      "小二附和：“听闻“清晨有雾”便停了。”",
      // 整行纯引语（narrationOnly 为空）
      "“昨日清晨大雾弥漫。”",
      // 未闭合多行引号持续超过 MAX_MULTILINE_QUOTE_LINES(8) 行后自动重置
      "“开启一段极长未闭合引语，第一行清晨",
      "第二行清晨",
      "第三行清晨",
      "第四行清晨",
      "第五行清晨",
      "第六行清晨",
      "第七行清晨",
      "第八行清晨",
      "第九行清晨",
      "第十行清晨", // 第 9 个后续行 openLineCount=9 > 8 触发重置，恢复正文扫描！
      "午后，众人散去。",
      "***",
      "林渊陷入回忆，脑海浮现旧日清晨。",
      "",
      "",
      // 连续两空行应退出回忆与引号状态
      "黄昏，山风渐凉。",
      "他虽回过神来，却又瞬间回忆起当年清晨。", // exit + start 同行 -> 保持 flashback
      "黎明时分的往事历历在目。",
      "# 尾声",
      "入夜，灯火初上。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 5,
      content,
      topology,
    })

    // 第 9 行重置后恢复扫描到「清晨」(6.5h < 正午 13h)，准确触发 P0 倒流
    const regression = report.issues.find((i) => i.code === "timeline_regression")
    expect(regression).toBeDefined()
    expect(regression?.severity).toBe("p0")
    // 尾声之前回忆中的「黎明」标记为 isFlashback=true，不触发倒流
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "黎明" && a.isFlashback)).toBe(true)
    expect(report.inferredTimeline.anchors.some((a) => a.rawText === "入夜" && !a.isFlashback)).toBe(true)
  })

  it("validates compound shichen adjacency, midnight wrap 亥子交替, shichen 中/正/过半/末 modifiers and invalid prefixes/suffixes", () => {
    const topology = buildCoverageTopology()
    const content = [
      // 非相邻复合时辰「子午之交」和回溯复合时辰「昨日寅卯之交」应忽略
      "子午之交乃虚词，昨日寅卯之交亦有旧事。",
      // 合法修饰符：卯过半(7.0h)、辰中三刻(9.0h)、巳中(11.0h)、次日子初(24h，此处先放合法前缀)
      "约莫卯过半，晨雾散尽。",
      "至辰中三刻，众人点卯。",
      "于巳中，山门大开。",
      // 非法「中」后缀、「木子时」非法前缀、「已未中」副词+未、「正午正」午非时钟前缀、「子正在」正非时钟后缀、「子中毒」中非时钟后缀
      "午中甲乙丙丁皆无意义，木子时、已未中、正午正、，子正在此、，子中毒皆非时辰。",
      // 行尾紧跟时辰（nextSlice 为空）
      "至申正",
      // 傍晚 -> 亥子交替(24.0h 午夜候选) -> 次日子初(带逗号) -> 丑初
      "戌正，山中静谧。",
      "亥子交替，更鼓齐鸣。",
      "次日，子初巡山开始。",
      "丑初，换班歇息。",
    ].join("\n")

    const report = evaluateSpatiotemporalContinuity({
      chapterNumber: 6,
      content,
      topology,
    })

    expect(report.passed).toBe(true)
    const rawTexts = report.inferredTimeline.anchors.map((a) => a.rawText)
    expect(rawTexts).toContain("卯过半")
    expect(rawTexts).toContain("辰中")
    expect(rawTexts).toContain("巳中")
    expect(rawTexts).toContain("亥子交替")
    expect(rawTexts).toContain("子初")
    expect(rawTexts).not.toContain("子午之交")
    expect(rawTexts).not.toContain("寅卯之交")
    expect(rawTexts).not.toContain("午中")
    expect(rawTexts).not.toContain("子时")
  })

  it("handles same-line explicit day + second clock rollover and midnight anchor when already after 2am", () => {
    const topology = buildCoverageTopology()
    // 显式第八日亥正(23h) 同行后紧跟子初(idx=1, allowRollover=true -> 第九日 0h)
    const report1 = evaluateSpatiotemporalContinuity({
      chapterNumber: 7,
      content: "第八日亥正入眠，子初忽闻异响。\n半夜，灯火复燃。",
      topology,
    })
    expect(report1.passed).toBe(true)
    // 亥正 = 7*24 + 23 = 191, 子初 = 8*24 = 192, 半夜(currentHourOfDay=0<=2) 保持 192
    expect(report1.inferredTimeline.endHours).toBe(8 * 24)

    // 已经过午后 (15h) 再见「子夜」 -> 顺延到 (day+1)*24
    const report2 = evaluateSpatiotemporalContinuity({
      chapterNumber: 8,
      content: "午后，林渊启程。\n子夜，终于抵达。",
      topology,
    })
    expect(report2.passed).toBe(true)
    expect(report2.inferredTimeline.endHours).toBe(24)
  })
})

describe("spatiotemporal-guard coverage: travel reachability, p1 teleport, injury recovery & dedup", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("flags unreachable_location when routes exist, skips when routes empty, and emits P1 for minor teleport shortfall", () => {
    const topology = buildCoverageTopology()

    // 1) 不可达地点 -> unreachable_location (p1, passed=true)
    const unreachableReport = evaluateSpatiotemporalContinuity({
      chapterNumber: 1,
      content: "清晨，陈墨在青云峰起行。\n黄昏，陈墨已登临孤悬岛。",
      topology,
      previousCharacterLocations: {
        陈墨: "青云峰",
        "   ": "青云峰",
        空地角色: "   ",
      },
    })
    expect(unreachableReport.passed).toBe(true)
    expect(unreachableReport.issues).toHaveLength(1)
    expect(unreachableReport.issues[0]).toMatchObject({
      code: "unreachable_location",
      severity: "p1",
      character: "陈墨",
      from: "青云峰",
      to: "孤悬岛",
    })

    // 2) 空 routes 时不报 unreachable_location
    const noRoutesTopology = buildCoverageTopology({ routes: [] })
    const noRouteReport = evaluateSpatiotemporalContinuity({
      chapterNumber: 1,
      content: "清晨，陈墨在青云峰。\n黄昏，陈墨在孤悬岛。",
      topology: noRoutesTopology,
      previousCharacterLocations: { 陈墨: "青云峰" },
    })
    expect(noRouteReport.issues).toEqual([])

    // 3) 轻微瞬移缺口 (0.25 < shortfall < 2 && available > 0) -> P1 非阻塞
    // 青云峰 -> 黑风谷 6h；辰初(8h) -> 未初(14h) 为 6h 可通过；辰正(9h) -> 未初(14h) 为 5h，shortfall=1h -> P1
    const minorTeleport = evaluateSpatiotemporalContinuity({
      chapterNumber: 1,
      content: "辰正，陈墨在主峰整装。\n未初，陈墨已入幽谷。",
      topology,
      previousCharacterLocations: { 陈墨: "青云峰" },
    })
    expect(minorTeleport.passed).toBe(true)
    expect(minorTeleport.issues).toHaveLength(1)
    expect(minorTeleport.issues[0]).toMatchObject({
      code: "impossible_teleport",
      severity: "p1",
      requiredHours: 6,
      availableHours: 5,
    })

    // 4) 同行出现同一地点的别名与正名，以及同地点停留不误报
    const samePlace = evaluateSpatiotemporalContinuity({
      chapterNumber: 1,
      content: "清晨，陈墨留在青云峰主峰议事。",
      topology,
      previousCharacterLocations: { 陈墨: "peak" },
    })
    expect(samePlace.issues).toEqual([])
  })

  it("evaluates mild P1 injury, deduplicates repeated exertion, applies max movementMultiplier, and respects recovery expiry", () => {
    const topology = buildCoverageTopology()

    // 1) 苏砚秋第 10 章：inj-mild 激活(combatPenalty=0.2 -> P1)，inj-resolved(resolvedChapter=10)与 inj-future(startChapter=20)不激活
    // 连续两行激战只报 1 次（reportedInjuryKeys 去重）
    const mildReport = evaluateSpatiotemporalContinuity({
      chapterNumber: 10,
      content: [
        "清晨，苏砚秋与敌全力出手激战。",
        "上午，苏砚秋再度纵身跃起狂奔追敌。",
      ].join("\n"),
      topology,
    })
    expect(mildReport.passed).toBe(true)
    const mildIssues = mildReport.issues.filter((i) => i.code === "premature_injury_recovery")
    expect(mildIssues).toHaveLength(1)
    expect(mildIssues[0]?.severity).toBe("p1")

    // 2) 林渊第 10 章有两个活跃伤势（movementMultiplier 2.0 与 2.5 -> 取最大值 2.5，青云峰->黑风谷需 6*2.5=15h）
    const multiDebuffReport = evaluateSpatiotemporalContinuity({
      chapterNumber: 10,
      content: "辰初，林渊在青云峰。\n未初，林渊已到黑风谷。",
      topology,
      previousCharacterLocations: { 林渊: "青云峰" },
    })
    expect(multiDebuffReport.passed).toBe(false)
    const tp = multiDebuffReport.issues.find((i) => i.code === "impossible_teleport")
    expect(tp?.requiredHours).toBe(15)

    // 3) explicitElapsedHours >= minRecoveryHours(30) 时，无 minRecoveryChapters 的伤势已恢复，不再告警
    const recoveredByHours = evaluateSpatiotemporalContinuity({
      chapterNumber: 10,
      content: "清晨，林渊全力出手激战百回合。",
      topology,
      explicitElapsedHours: 36,
    })
    expect(recoveredByHours.passed).toBe(true)
    expect(recoveredByHours.issues).toEqual([])
    expect(recoveredByHours.inferredTimeline.elapsedHours).toBe(36)

    // 4) 超过 approxMaxChapters（30h -> ceil(30/24)=2 章，第 12 章已过恢复期）也不再告警
    const recoveredByChapters = evaluateSpatiotemporalContinuity({
      chapterNumber: 12,
      content: "清晨，林渊全力出手激战百回合。",
      topology,
    })
    expect(recoveredByChapters.passed).toBe(true)
    expect(recoveredByChapters.issues).toEqual([])
  })
})

describe("spatiotemporal-guard coverage: project runner & error/fallback branches", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("loads topology automatically, reads formal chapters (specific & latest), and throws clear errors when missing", async () => {
    const topology = buildCoverageTopology()
    const loadTopoSpy = vi.spyOn(worldTopology, "loadWorldTopology").mockResolvedValue(topology)
    const listSpy = vi.spyOn(fsCommands, "listDirectory").mockImplementation(async (dir: string) => {
      if (dir.endsWith("/QM/chapters")) {
        return [
          { name: "第01章.md", path: "/proj/QM/chapters/第01章.md", is_dir: false },
          { name: "第02章.md", path: "/proj/QM/chapters/第02章.md", is_dir: false },
        ]
      }
      throw new Error("ENOENT")
    })
    const readSpy = vi.spyOn(fsCommands, "readFile").mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("第01章.md")) return "青云峰雾气缭绕，并无时间词。"
      if (filePath.endsWith("第02章.md")) return "清晨，林渊在青云峰议事。"
      throw new Error(`ENOENT: ${filePath}`)
    })

    // 1) 未传 topology、content、chapterNumber -> 自动加载 topology 并取最新正式章（第 2 章）
    const latestReport = await checkProjectSpatiotemporalContinuity("/proj")
    expect(loadTopoSpy).toHaveBeenCalledWith("/proj")
    expect(latestReport.chapterNumber).toBe(2)
    expect(latestReport.passed).toBe(true)

    // 2) 指定第 1 章（chapterNumber <= 1 走快速返回不读前章）
    const ch1Report = await checkProjectSpatiotemporalContinuity("/proj", { chapterNumber: 1 })
    expect(ch1Report.chapterNumber).toBe(1)
    expect(ch1Report.passed).toBe(true)

    // 2.5) 指定第 5 章但项目仅有第 1/2 章与空位置角色状态 -> prevFile=undefined 且空位置被过滤
    readSpy.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith(".novel/character-states.json")) {
        return JSON.stringify({
          characters: [
            {
              characterName: "无地者",
              currentLocation: "   ",
              status: "正常",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 4,
              lastUpdatedAt: "2026-12-31T00:00:00Z",
            },
          ],
          lastUpdated: "2026-12-31T00:00:00Z",
        })
      }
      throw new Error(`ENOENT: ${filePath}`)
    })
    const ch5Report = await checkProjectSpatiotemporalContinuity("/proj", {
      chapterNumber: 5,
      content: "清晨，落霞镇微雨。",
      topology,
    })
    expect(ch5Report.passed).toBe(true)

    // 3) 指定不存在的正式章 -> 抛错
    await expect(
      checkProjectSpatiotemporalContinuity("/proj", { chapterNumber: 99, topology }),
    ).rejects.toThrow("找不到第 99 章正式正文文件")

    // 4) 项目下无任何正式章且未传 content -> 抛错
    listSpy.mockRejectedValue(new Error("ENOENT"))
    await expect(
      checkProjectSpatiotemporalContinuity("/proj", { topology }),
    ).rejects.toThrow("未提供正文 content 且项目下无可用正式章节")
    readSpy.mockRestore()
  })

  it("handles draftId missing with/without inline content, draft content loading, and prior context read failures", async () => {
    const topology = buildCoverageTopology()
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    // 1) draftId 找不到且无 inline content -> 抛错
    vi.spyOn(draftManager, "readChapterDraftById").mockResolvedValueOnce(null)
    await expect(
      checkProjectSpatiotemporalContinuity("/proj", { draftId: "draft-missing", topology }),
    ).rejects.toThrow("找不到草稿 draft-missing")

    // 2) draftId 找不到但有 inline content 且缺 chapterNumber -> 记 warn 并返回 skipped + draftId
    vi.spyOn(draftManager, "readChapterDraftById").mockResolvedValueOnce(null)
    const skippedDraft = await checkProjectSpatiotemporalContinuity("/proj", {
      draftId: "draft-meta-missing",
      content: "清晨，众人议事。",
      topology,
    })
    expect(skippedDraft.skipped).toBe(true)
    expect(skippedDraft.draftId).toBe("draft-meta-missing")
    expect(warnSpy).toHaveBeenCalledWith(
      "spatiotemporal-guard",
      expect.stringContaining("Draft metadata not found"),
      expect.objectContaining({ draftId: "draft-meta-missing" }),
    )

    // 3) draftId 命中且无 inline content -> 读取 draft.content 并自动合并显式 prior 与前章失败容错
    vi.spyOn(draftManager, "readChapterDraftById").mockResolvedValueOnce({
      id: "draft-ch5",
      chapterName: "第5章 夜行",
      content: "清晨，陈墨在青云峰点检行囊。",
      createdAt: 1,
      status: "draft",
    })
    vi.spyOn(fsCommands, "readFile").mockRejectedValue(new Error("EIO: read fail"))
    vi.spyOn(fsCommands, "listDirectory").mockImplementation(async (dir: string) => {
      if (dir.endsWith("/QM/chapters")) {
        return [{ name: "第04章.md", path: "/proj/QM/chapters/第04章.md", is_dir: false }]
      }
      throw new Error("ENOENT")
    })

    const draftReport = await checkProjectSpatiotemporalContinuity("/proj", {
      draftId: "draft-ch5",
      topology,
      previousCharacterLocations: { 陈墨: "青云峰" },
    })
    expect(draftReport.chapterNumber).toBe(5)
    expect(draftReport.draftId).toBe("draft-ch5")
    expect(draftReport.passed).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      "spatiotemporal-guard",
      expect.stringContaining("Failed to load character-states.json"),
      expect.anything(),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "spatiotemporal-guard",
      expect.stringContaining("Failed to load prior chapter text"),
      expect.anything(),
    )

    // 4) 同时传入 previousCharacterLocations 与 previousTimestampHours 时跳过前章 IO
    const fastPath = await checkProjectSpatiotemporalContinuity("/proj", {
      chapterNumber: 5,
      content: "正午，陈墨在青云峰。",
      topology,
      previousCharacterLocations: { 陈墨: "青云峰" },
      previousTimestampHours: 6,
    })
    expect(fastPath.passed).toBe(true)
  })
})
