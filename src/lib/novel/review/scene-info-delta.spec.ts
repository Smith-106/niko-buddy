// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSummariesStore } from "../chapter/chapter-summaries"
import type { CognitionState } from "../character"
import type { DiscoveredChapterFile } from "../planning/chapter-dir-discovery"

const hoisted = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  discoverProjectChapterFiles: vi.fn<
    (projectPath: string, logScope: string) => Promise<DiscoveredChapterFile[]>
  >(),
  loadChapterSummaries: vi.fn<(projectPath: string) => Promise<ChapterSummariesStore>>(),
  loadCognitionState: vi.fn<(projectPath: string) => Promise<CognitionState | null>>(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: hoisted.readFile,
}))

vi.mock("../planning/chapter-dir-discovery", () => ({
  discoverProjectChapterFiles: hoisted.discoverProjectChapterFiles,
}))

vi.mock("../chapter/chapter-summaries", () => ({
  loadChapterSummaries: hoisted.loadChapterSummaries,
}))

vi.mock("../character", () => ({
  loadCognitionState: hoisted.loadCognitionState,
}))

import { analyzeSceneInfoDelta, splitChapterIntoScenes } from "./scene-info-delta"

const PROJECT = "E:/SubtextBook"

describe("scene-info-delta", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.discoverProjectChapterFiles.mockResolvedValue([])
    hoisted.loadChapterSummaries.mockResolvedValue({ entries: [], lastUpdated: "" })
    hoisted.loadCognitionState.mockResolvedValue(null)
    hoisted.readFile.mockResolvedValue("")
  })

  it("splits prose into logical scenes via dividers and time/location transitions", () => {
    const prose = [
      "青云城东街细雨绵绵，林渊独自清点账册。",
      "账册角落残留半枚朱砂印记。",
      "***",
      "茶楼雅间内檀香袅袅，赵管事端起青瓷茶盏。",
      "与此同时，城南仓库外潜伏着三名黑衣暗哨。",
    ].join("\n")

    const scenes = splitChapterIntoScenes(prose)
    expect(scenes).toHaveLength(3)
    expect(scenes[0].startLine).toBe(1)
    expect(scenes[1].startLine).toBe(4)
    expect(scenes[2].startLine).toBe(5)
  })

  it("flags low_info_water_scene when a scene merely recaps facts from prior 5 chapters", async () => {
    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: [
        {
          chapter: 8,
          happened: "青云城粮仓起火，赵管事克扣赈灾粮款并贿赂盐运使，林渊查到账本缺口。",
          stateChanges: [
            { kind: "character", entity: "赵管事", change: "克扣赈灾粮款贿赂盐运使" },
            { kind: "item", entity: "青云城粮仓账本", change: "林渊查到账本缺口" },
          ],
          keyReveals: ["青云城粮仓起火与赵管事克扣赈灾粮款有关", "盐运使收受贿赂"],
          endingHook: "账本缺口指向城守府",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const content = [
      "---",
      "title: 第10章",
      "---",
      "酒肆里几名闲汉又说了一遍之前的事，复述着青云城粮仓起火，众所周知赵管事克扣赈灾粮款并贿赂盐运使，林渊早就查到账本缺口，众人原原本本转述先前听闻的粮仓旧闻。",
      "***",
      "入夜，林渊潜入北郊废弃窑厂，发现铸币私模与失踪钦差佩剑，当场揭露幕后主使竟是兵部侍郎沈苍，并与潜伏密探签下反间盟约。",
    ].join("\n")

    const report = await analyzeSceneInfoDelta(PROJECT, {
      chapterNumber: 10,
      content,
      povCharacter: "林渊",
    })

    expect(report.sceneCount).toBe(2)
    expect(report.scenes[0].isWaterScene).toBe(true)
    expect(report.scenes[0].flag).toBe("low_info_water_scene")
    expect(report.scenes[1].isWaterScene).toBe(false)
    expect(report.scenes[1].infoDeltaRatio).toBeGreaterThan(report.scenes[0].infoDeltaRatio)
    expect(report.waterScenes).toHaveLength(1)
    expect(report.waterScenes[0].sceneIndex).toBe(1)
  })

  it("scores high subtextDensity and detects dramaticIronyTurns from cognition asymmetry", async () => {
    hoisted.loadCognitionState.mockResolvedValue({
      characters: [
        {
          character: "林渊",
          knows: ["茶盏下藏有密信"],
          doesNotKnow: ["裴玄度已调换玉玺"],
          misbelieves: ["裴玄度仍在北疆养伤"],
        },
        {
          character: "裴玄度",
          knows: ["已调换玉玺"],
          doesNotKnow: ["林渊已识破暗哨"],
        },
      ],
      readerKnows: ["裴玄度已暗中调换玉玺并提前回京"],
      lastUpdatedChapter: 9,
    })

    const content = [
      "裴玄度指尖微顿，不动声色地轻抿茶汤，意味深长地笑道：「听说北疆风雪甚寒，我在北疆养伤这些时日，倒叫林兄费心守着玉玺了。」",
      "林渊垂眸笑而不语，话锋一转试探道：「玉玺安稳得很，倒是裴兄提前回京，不知暗哨可曾报过平安？」",
      "裴玄度眼神一闪，唇角微勾，故作从容地搁下青瓷杯。",
    ].join("\n")

    const report = await analyzeSceneInfoDelta(PROJECT, {
      chapterNumber: 10,
      content,
      povCharacter: "林渊",
    })

    expect(report.dramaticIronyTurnCount).toBeGreaterThanOrEqual(2)
    expect(report.dramaticIronyTurns.some((t) => t.kind === "reader_asymmetry")).toBe(true)
    expect(report.dramaticIronyTurns.some((t) => t.kind === "misbelief_tension")).toBe(true)
    expect(report.subtextDensity).toBeGreaterThanOrEqual(65)
  })

  it("loads chapter content from discovered chapter files when content option is omitted", async () => {
    hoisted.discoverProjectChapterFiles.mockResolvedValue([
      {
        name: "第5章.md",
        path: `${PROJECT}/QM/chapters/第5章.md`,
        dirPriority: 0,
        byName: 5,
      },
    ])
    hoisted.readFile.mockResolvedValue(
      "---\ntitle: 第5章\n---\n林渊在玄铁矿洞发现古老符文，突破炼气六层并夺取灵脉核心。",
    )

    const report = await analyzeSceneInfoDelta(PROJECT, { chapterNumber: 5 })
    expect(report.chapterNumber).toBe(5)
    expect(report.sceneCount).toBe(1)
    expect(report.scenes[0].isWaterScene).toBe(false)
  })

  it("Issue #151 P2: expanded CJK_STOPWORDS avoids false low_info_water_scene on narrative glue", async () => {
    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: [
        {
          chapter: 9,
          happened: "众人沉默片刻后缓缓起身，目光平静，不由得皱眉轻声说道，此刻似乎应该转身离开这里。",
          stateChanges: [],
          keyReveals: ["他们其实已经知道这件事，但是并没有立刻回应"],
          endingHook: "他冷冷看着面前，摇摇头微微叹气",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const freshEventScene =
      "众人沉默片刻后缓缓抬头，目光平静，不由得皱眉轻声说道。此刻林渊转身推开铜门，从密窖暗匣中取出冰魄玄铁与沧溟海图，顺势点燃硫磺信标。"

    const report = await analyzeSceneInfoDelta(PROJECT, {
      chapterNumber: 10,
      content: freshEventScene,
    })

    expect(report.sceneCount).toBe(1)
    expect(report.scenes[0].isWaterScene).toBe(false)
    expect(report.scenes[0].infoDeltaRatio).toBeGreaterThanOrEqual(0.5)
  })
})
