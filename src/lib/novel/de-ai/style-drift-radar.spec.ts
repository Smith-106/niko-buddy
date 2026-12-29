// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { logger } from "@/lib/utils"
import type { WritingStyleStore } from "../skills/writing-style-store"
import { evaluateStyleDimensions24 } from "./style-dual-mode"
import {
  auditProjectStyleDriftRadar,
  clearProjectStyleBaselineCache,
  evaluateGoldenPeriodRetention,
  evaluateStyleDriftRadar24,
} from "./style-drift-radar"

const CLEAN_CHAPTER_TEXT = [
  "“门外是谁？”林渊压低声音，左手已经摸到了桌沿那枚冰凉的青铜钥匙。",
  "冷风从门缝钻进来，吹得油灯火苗晃了两下。走廊尽头传来一阵急促的脚步声，紧接着铁门被推开半尺，雨点砸在石阶上发出清脆的噼啪声，院子里弥漫着潮湿的泥土气味。",
  "“是我，周明。”门外的人喘了口气，压着嗓子喊道，“账本被人动过了，你马上出来看！”",
  "林渊迈步跨过门槛，伸手一把拽住他的袖口。",
  "“谁干的？什么时候的事？”林渊盯着他发白的脸色问。",
  "“就在刚才，巡夜的护卫刚走，后窗的锁就被撬开了。咱们要是再晚一步，明天早上整个铺子都得被人封门！”周明甩开手里的雨水，回头指着漆黑的巷口，“你看，那道影子还没走远呢！”",
  "林渊抓起墙角的铁棍，冲进了夜雨里。",
  "“站住！把账本留下！”他在巷口大喝一声，脚步踩过积水溅起一片寒意，前方的黑影猛然回头，手里亮起一抹刺眼的寒光。",
].join("\n\n")

const CLEAN_ALT_CHAPTER_TEXT = [
  "“你真打算今晚去码头？”周明蹲在石阶上，手里攥着一把生锈的铁钳。",
  "江面刮起冷风，码头的木栈桥在浪头拍打下咯吱作响。远处的货船熄了大半灯火，只有船尾挂着一盏暗红的风灯，在潮湿的夜雾里微微摇晃，空气里满是铁锈和河泥的气味。",
  "“不去不行，线索就在三号仓。”林渊拉紧衣领，抬手按住腰间的短刀，“你守在桥头，见人来就吹哨。”",
  "周明点头。",
  "“要是三刻钟我没出来，你就直接去衙门报信，别一个人硬闯！”林渊低声叮嘱完，弯腰掠进木箱阴影里。",
  "“行吧，你自己小心点！”周明压低声音应了一句，紧盯着栈桥尽头的脚步声。",
  "林渊摸到铁门前，刚要拔出铁丝开锁，门后却突然传来一声清脆的机括轻响——里面有人在等他？",
].join("\n\n")

const LOW_DIALOGUE_TEXT = [
  "青石长街在暮色中缓缓铺开，屋檐下的木牌在晚风里轻轻摇摆，街角石槽里积着昨夜未干的雨水，远处钟楼敲响了晚课的钟声。",
  "巡街的差役背着长刀穿过拱桥，沿着河岸慢慢巡视过每一扇紧闭的铺门，直到灯笼的光亮消失在城南坊市的转角。",
  "阁楼里的炭盆烧得安静，桌面摊开着半卷泛黄的旧账册，墨迹沿着纸页边缘微微晕开，窗外只有夜雾悄无声息地漫过瓦顶。",
  "更夫提着铜锣走到巷尾，敲了两下便继续往前行进，整条街巷重新落回一片平缓而绵长的寂静之中。",
].join("\n\n")

const TOFU_BLOCK_TEXT = [
  "“风起了，我们该回屋。”陈默收起桌上的木盒，转身走过门槛，顺手拉紧了半掩的木窗，看着院子里的青砖渐渐被雨水打湿。",
  "“灯暗了，我去添点油。”周明提着瓷壶走到桌前，弯腰拧开灯罩，将新油缓缓倒进铜盏里，又拿火折子重新把灯芯点亮。",
  "“路滑了，明早再动身。”陈默坐回木椅，端起温热的粗茶喝了一口，抬眼望向门外黑沉沉的屋檐，伸手拂去袖口的灰尘。",
  "“锁好了，院门已栓牢。”周明拍了拍手上的水珠，走到墙边放下铁闩，回头把干毛巾递给陈默，顺便收拾好桌上的茶碗。",
  "“夜深了，先歇两个时辰。”陈默吹灭墙角多余的蜡烛，合上随身带着的笔记，起身走到里间铺好被褥，静静听着窗外雨声。",
].join("\n\n")

const SLOP_AND_ABSTRACT_TEXT = [
  "值得一提的是，这一切显然令人震惊，某种意义上说白了就是一场不可否认的转折。他心中五味杂陈，内心深处悲愤交加，百感交集，心里很不是滋味，感到非常沉重。",
  "总而言之，综上所述，毫无疑问空气仿佛凝固，时间仿佛静止，空气中弥漫着无法言说的紧张。他嘴角勾起一丝冷笑，眼神中闪过一丝不易察觉的光芒，不禁陷入了沉思。",
  "与此同时，紧接着，就在这时，恰在此时，他心中暗道这件事至关重要，深吸一口气，眉头紧皱，不由自主地握紧了拳头，心中充满了疑惑和不安。",
  "实际上，事实上，不难发现命运的齿轮已经开始转动，一切才刚刚开始，他情绪复杂，愤怒无比，陷入沉思，仿佛在诉说着一段难以忘怀的往事。",
].join("\n\n")

describe("style-drift-radar (Wave 3C / Issue #104-3)", () => {
  it("reports healthy status when a clean chapter matches the 24D baseline", () => {
    const baseline24D = evaluateStyleDimensions24(CLEAN_CHAPTER_TEXT)
    const report = evaluateStyleDriftRadar24({
      chapterNumber: 12,
      text: CLEAN_CHAPTER_TEXT,
      baseline24D,
      recentChapterTexts: [
        { chapterNumber: 10, text: CLEAN_CHAPTER_TEXT },
        { chapterNumber: 11, text: CLEAN_CHAPTER_TEXT },
      ],
    })

    expect(report.hasBaseline).toBe(true)
    expect(report.status).toBe("healthy")
    expect(report.driftScore).toBe(0)
    expect(report.alerts).toEqual([])
    expect(report.currentChapter.dialogueRatio).toBeGreaterThanOrEqual(0.25)
    expect(report.currentChapter.paraSd).toBeGreaterThanOrEqual(18)
    expect(report.rolling5Chapter.windowSize).toBe(3)
    expect(report.rolling5Chapter.chapterNumbers).toEqual([10, 11, 12])
  })

  it("triggers exact alert codes for low dialogue ratio, tofu-block paraSd collapse, high AI slop, abstract emotion creep, and 24D dimension drift", () => {
    const baseline24D = evaluateStyleDimensions24(CLEAN_CHAPTER_TEXT)

    const lowDialogueReport = evaluateStyleDriftRadar24({
      chapterNumber: 5,
      text: LOW_DIALOGUE_TEXT,
      baseline24D,
    })
    expect(lowDialogueReport.alerts.some((a) => a.code === "dialogue_ratio_low")).toBe(true)
    expect(lowDialogueReport.alerts.some((a) => a.code === "dimension_drift")).toBe(true)
    expect(lowDialogueReport.status).not.toBe("healthy")

    const tofuReport = evaluateStyleDriftRadar24({
      chapterNumber: 6,
      text: TOFU_BLOCK_TEXT,
      baseline24D,
    })
    expect(tofuReport.currentChapter.paraSd).toBeLessThan(18)
    expect(tofuReport.alerts.some((a) => a.code === "para_sd_collapse")).toBe(true)

    const slopReport = evaluateStyleDriftRadar24({
      chapterNumber: 7,
      text: SLOP_AND_ABSTRACT_TEXT,
      baseline24D,
    })
    expect(slopReport.alerts.some((a) => a.code === "slop_resurgence")).toBe(true)
    expect(slopReport.alerts.some((a) => a.code === "abstract_emotion_creep")).toBe(true)
    expect(slopReport.status).toBe("drifted")
    expect(slopReport.driftScore).toBeGreaterThanOrEqual(45)
  })

  it("computes an accurate 5-chapter sliding window mean including current chapter and latest 4 recent chapters", () => {
    const chapters = [
      { chapterNumber: 1, text: SLOP_AND_ABSTRACT_TEXT }, // 超出 5 章窗口，不应计入
      { chapterNumber: 2, text: CLEAN_CHAPTER_TEXT },
      { chapterNumber: 3, text: CLEAN_ALT_CHAPTER_TEXT },
      { chapterNumber: 4, text: LOW_DIALOGUE_TEXT },
      { chapterNumber: 5, text: CLEAN_CHAPTER_TEXT },
    ]
    const report = evaluateStyleDriftRadar24({
      chapterNumber: 6,
      text: CLEAN_ALT_CHAPTER_TEXT,
      recentChapterTexts: chapters,
    })

    expect(report.rolling5Chapter.windowSize).toBe(5)
    expect(report.rolling5Chapter.chapterNumbers).toEqual([2, 3, 4, 5, 6])

    const expectedDialogueValues = [
      evaluateStyleDimensions24(CLEAN_CHAPTER_TEXT).metrics.dialogueRatio,
      evaluateStyleDimensions24(CLEAN_ALT_CHAPTER_TEXT).metrics.dialogueRatio,
      evaluateStyleDimensions24(LOW_DIALOGUE_TEXT).metrics.dialogueRatio,
      evaluateStyleDimensions24(CLEAN_CHAPTER_TEXT).metrics.dialogueRatio,
      evaluateStyleDimensions24(CLEAN_ALT_CHAPTER_TEXT).metrics.dialogueRatio,
    ]
    const expectedMean =
      Math.round((expectedDialogueValues.reduce((a, b) => a + b, 0) / 5) * 1000) / 1000
    expect(report.rolling5Chapter.dialogueRatio).toBeCloseTo(expectedMean, 3)
  })

  it("distinguishes strong Golden-3 / Free-30 openings from flat or sloppy openings", () => {
    const strongChapters = Array.from({ length: 6 }, (_, idx) => ({
      chapterNumber: idx + 1,
      text: idx % 2 === 0 ? CLEAN_CHAPTER_TEXT : CLEAN_ALT_CHAPTER_TEXT,
    }))
    const strongAudit = evaluateGoldenPeriodRetention(strongChapters)
    expect(strongAudit.status).toBe("strong")
    expect(strongAudit.score).toBeGreaterThanOrEqual(75)
    expect(strongAudit.goldenThree.complete).toBe(true)
    expect(strongAudit.goldenThree.dialogueFloorPassed).toBe(true)
    expect(strongAudit.goldenThree.rhythmHealthy).toBe(true)
    expect(strongAudit.goldenThree.slopClean).toBe(true)
    expect(strongAudit.goldenThree.hookPresenceRatio).toBe(1)

    const weakChapters = [
      { chapterNumber: 1, text: LOW_DIALOGUE_TEXT },
      { chapterNumber: 2, text: TOFU_BLOCK_TEXT },
      { chapterNumber: 3, text: SLOP_AND_ABSTRACT_TEXT },
      { chapterNumber: 4, text: SLOP_AND_ABSTRACT_TEXT },
      { chapterNumber: 5, text: SLOP_AND_ABSTRACT_TEXT },
      { chapterNumber: 6, text: SLOP_AND_ABSTRACT_TEXT },
    ]
    const weakAudit = evaluateGoldenPeriodRetention(weakChapters)
    expect(weakAudit.status).toBe("at_risk")
    expect(weakAudit.score).toBeLessThan(50)
    expect(weakAudit.goldenThree.findings.length).toBeGreaterThan(0)
    expect(weakAudit.freeThirty.dialogueFloorViolations.length).toBeGreaterThan(0)
    expect(weakAudit.freeThirty.paraSdCollapseChapters).toContain(2)
    expect(weakAudit.freeThirty.slopTrend).toBe("worsening")
  })

  it("surfaces [object Object] writing-style.json corruption on startup and scans QM/chapters cleanly", async () => {
    const projectPath = "/mock-book"
    const baseline24D = evaluateStyleDimensions24(CLEAN_CHAPTER_TEXT)
    const files: Record<string, string> = {
      [`${projectPath}/QM/chapters/001.md`]: `---\nchapter_number: 1\n---\n\n${CLEAN_CHAPTER_TEXT}`,
      [`${projectPath}/QM/chapters/002.md`]: `---\nchapter_number: 2\n---\n\n${CLEAN_ALT_CHAPTER_TEXT}`,
      [`${projectPath}/QM/chapters/003.md`]: `---\nchapter_number: 3\n---\n\n${CLEAN_CHAPTER_TEXT}`,
      [`${projectPath}/chapters/004.md`]: `---\nchapter_number: 4\n---\n\n${SLOP_AND_ABSTRACT_TEXT}`,
    }

    const listDirectory = vi.fn(async (dirPath: string): Promise<FileNode[]> => {
      if (dirPath === `${projectPath}/chapters`) {
        return [{ name: "004.md", path: `${projectPath}/chapters/004.md`, is_dir: false }]
      }
      if (dirPath === `${projectPath}/QM/chapters`) {
        return [
          { name: "001.md", path: `${projectPath}/QM/chapters/001.md`, is_dir: false },
          { name: "002.md", path: `${projectPath}/QM/chapters/002.md`, is_dir: false },
          { name: "003.md", path: `${projectPath}/QM/chapters/003.md`, is_dir: false },
        ]
      }
      const err = new Error(`ENOENT: no such file or directory, scandir '${dirPath}'`)
      throw err
    })
    const readFile = vi.fn(async (filePath: string) => {
      const hit = files[filePath]
      if (hit === undefined) throw new Error(`ENOENT: ${filePath}`)
      return hit
    })

    const mockStore: WritingStyleStore = {
      version: 1,
      enabledStyleId: "preset-1",
      styles: [
        {
          id: "preset-1",
          name: "冷峻悬疑风",
          sourceBook: "样书",
          createdAt: 1,
          updatedAt: 2,
          profile: {
            schemaVersion: 1,
            generatedAt: 1,
            sampledChapterIds: ["ch-1"],
            narrativeDensity: "紧凑",
            descriptionWeight: "克制",
            emotionRendering: "动作外化",
            sentenceStyle: "短句",
            rhetoricDensity: "克制",
            transitionStyle: "直切",
            narrativeVoice: "第三人称有限",
            dialogueStyle: "短促口语",
            thematicHabits: "",
            constitution: "保持克制动作叙事",
            samples: [],
            dimensions24: baseline24D,
          },
        },
      ],
    }

    const inspectWritingStyleCorruption = vi.fn(async () => ({
      exists: true,
      corrupted: true,
      parseError: null,
      corruptedSampleCount: 2,
      affectedPresets: [
        {
          presetId: "preset-1",
          presetName: "冷峻悬疑风",
          objectStringCount: 2,
          nonStringCount: 0,
          blankStringCount: 0,
          totalCorruptedSamples: 2,
        },
      ],
      repairHint: "检测到 writing-style.json 含 [object Object] 污染",
    }))

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const audit = await auditProjectStyleDriftRadar(projectPath, {
        deps: {
          listDirectory,
          readFile,
          inspectWritingStyleCorruption,
          loadWritingStyleStore: vi.fn(async () => mockStore),
        },
      })

      expect(audit.schemaHealth.healthy).toBe(false)
      expect(audit.schemaHealth.corruptionDetected).toBe(true)
      expect(audit.schemaHealth.corruptedSampleCount).toBe(2)
      expect(audit.schemaHealth.issues.some((msg) => msg.includes("[object Object]"))).toBe(true)
      expect(audit.scannedChapterCount).toBe(4)
      expect(audit.latestChapterNumber).toBe(4)
      expect(audit.hasBaseline24D).toBe(true)
      expect(audit.driftRadar?.status).toBe("drifted")
      expect(audit.driftRadar?.alerts.some((a) => a.code === "slop_resurgence")).toBe(true)
      expect(audit.goldenPeriodRetention.goldenThree.complete).toBe(true)
      expect(audit.goldenPeriodRetention.goldenThree.score).toBeGreaterThanOrEqual(75)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("logs via logger.warn when chapter reads or style store fail instead of silently swallowing errors", async () => {
    const projectPath = "/broken-book"
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const audit = await auditProjectStyleDriftRadar(projectPath, {
        deps: {
          listDirectory: vi.fn(async (dirPath: string): Promise<FileNode[]> => {
            if (dirPath === `${projectPath}/chapters`) {
              return [{ name: "001.md", path: `${projectPath}/chapters/001.md`, is_dir: false }]
            }
            throw new Error(`EACCES: permission denied '${dirPath}'`)
          }),
          readFile: vi.fn(async () => {
            throw new Error("EIO: disk read error")
          }),
          inspectWritingStyleCorruption: vi.fn(async () => {
            throw new Error("EACCES: cannot read writing-style.json")
          }),
          loadWritingStyleStore: vi.fn(async () => {
            throw new Error("EACCES: store unreadable")
          }),
        },
      })

      expect(audit.schemaHealth.healthy).toBe(false)
      expect(audit.schemaHealth.corruptionDetected).toBe(true)
      expect(audit.unreadableFiles).toHaveLength(1)
      expect(audit.driftRadar).toBeNull()
      expect(audit.goldenPeriodRetention.status).toBe("at_risk")
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("Issue #112 (#104-3): includeRetention=false scans only recent windowChapters on a 450-chapter book and caches baseline in memory", async () => {
    clearProjectStyleBaselineCache()
    const projectPath = "/epic-450-book"
    const all450Files: FileNode[] = Array.from({ length: 450 }, (_, idx) => {
      const ch = idx + 1
      const padded = String(ch).padStart(3, "0")
      return { name: `第${padded}章.md`, path: `${projectPath}/chapters/第${padded}章.md`, is_dir: false }
    })

    const listDirectory = vi.fn(async (dirPath: string): Promise<FileNode[]> =>
      dirPath === `${projectPath}/chapters` ? all450Files : [],
    )
    const fastReadSpy = vi.fn(async (p: string) => {
      const numMatch = /(\d+)/.exec(p.split("/").pop() ?? "")
      const chNum = numMatch ? Number(numMatch[1]) : 1
      return `---\nchapter_number: ${chNum}\n---\n\n${CLEAN_CHAPTER_TEXT}`
    })
    const baseline24D = evaluateStyleDimensions24(CLEAN_CHAPTER_TEXT)
    const mockStore: WritingStyleStore = {
      version: 1,
      enabledStyleId: "preset-450",
      styles: [
        {
          id: "preset-450",
          name: "长篇基线风",
          sourceBook: "test",
          createdAt: 1735430400000,
          updatedAt: 1735430400000,
          profile: {
            schemaVersion: 1,
            generatedAt: 1735430400000,
            sampledChapterIds: ["ch-1"],
            narrativeDensity: "紧凑",
            descriptionWeight: "克制",
            emotionRendering: "冷峻",
            sentenceStyle: "短句",
            rhetoricDensity: "克制",
            transitionStyle: "直切",
            narrativeVoice: "第三人称有限",
            dialogueStyle: "短促口语",
            thematicHabits: "",
            constitution: "保持克制动作叙事",
            samples: [],
            dimensions24: baseline24D,
          },
        },
      ],
    }

    // 1) 有持久化 24D 基线 + includeRetention=false：450 章书仅读取窗口内 <= 6 章
    const fastAudit = await auditProjectStyleDriftRadar(projectPath, {
      targetChapterNumber: 450,
      includeRetention: false,
      deps: {
        listDirectory,
        readFile: fastReadSpy,
        inspectWritingStyleCorruption: vi.fn(async () => ({
          exists: true,
          corrupted: false,
          parseError: null,
          corruptedSampleCount: 0,
          affectedPresets: [],
        })),
        loadWritingStyleStore: vi.fn(async () => mockStore),
      },
    })

    expect(fastAudit.retentionSkipped).toBe(true)
    expect(fastAudit.totalDiscoveredChapterCount).toBe(450)
    expect(fastAudit.scannedChapterCount).toBeLessThanOrEqual(6)
    expect(fastReadSpy.mock.calls.length).toBeLessThanOrEqual(6)
    expect(fastAudit.hasBaseline24D).toBe(true)
    expect(fastAudit.resolvedBaseline24D).not.toBeNull()
    expect(fastAudit.recentChapterSamples?.length).toBe(5)
    expect(fastAudit.summary).toContain("retention=skipped")

    // 2) 无持久化预设基线时：首次全扫计算并缓存内存 24D 基线；第二次调用命中缓存仅读窗口 <= 6 章
    clearProjectStyleBaselineCache()
    const smallProject = "/no-preset-book"
    const files20: FileNode[] = Array.from({ length: 20 }, (_, i) => ({
      name: `第${String(i + 1).padStart(3, "0")}章.md`,
      path: `${smallProject}/chapters/第${String(i + 1).padStart(3, "0")}章.md`,
      is_dir: false,
    }))
    const readSpy = vi.fn(async (p: string) => {
      const numMatch = /(\d+)/.exec(p.split("/").pop() ?? "")
      const chNum = numMatch ? Number(numMatch[1]) : 1
      return `---\nchapter_number: ${chNum}\n---\n\n${CLEAN_CHAPTER_TEXT}`
    })
    const emptyStoreDeps = {
      listDirectory: vi.fn(async (dirPath: string): Promise<FileNode[]> =>
        dirPath === `${smallProject}/chapters` ? files20 : [],
      ),
      readFile: readSpy,
      inspectWritingStyleCorruption: vi.fn(async () => ({
        exists: false,
        corrupted: false,
        parseError: null,
        corruptedSampleCount: 0,
        affectedPresets: [],
      })),
      loadWritingStyleStore: vi.fn(async () => ({ version: 1 as const, enabledStyleId: null, styles: [] })),
    }

    const first = await auditProjectStyleDriftRadar(smallProject, {
      targetChapterNumber: 20,
      includeRetention: false,
      deps: emptyStoreDeps,
    })
    expect(readSpy).toHaveBeenCalledTimes(20)
    expect(first.hasBaseline24D).toBe(true)

    readSpy.mockClear()
    const second = await auditProjectStyleDriftRadar(smallProject, {
      targetChapterNumber: 20,
      includeRetention: false,
      deps: emptyStoreDeps,
    })
    expect(readSpy.mock.calls.length).toBeLessThanOrEqual(6)
    expect(second.hasBaseline24D).toBe(true)
    expect(second.scannedChapterCount).toBeLessThanOrEqual(6)
  })
})
