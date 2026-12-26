// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-planning.spec — 规划与长篇台账域总管（planning_studio）完整单元测试。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CharacterState, CharacterStateStore } from "../character/character-state"
import type { ForeshadowingStore } from "../planning/foreshadowing-tracker"
import type { OutlineModel, OutlineModelChapter } from "../planning/outline-model"
import type { OutlineModelLoadResult } from "../planning/outline-model-store"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import type { OutlineSceneBeat } from "../director/scene-beats"
import type { SubplotBoardStore } from "../planning/subplot-board"
import type { TimelineFile } from "../planning/timeline"

const hoisted = vi.hoisted(() => ({
  loadOutlineModel: vi.fn<() => Promise<OutlineModelLoadResult>>(),
  saveOutlineModel: vi.fn<(projectPath: string, model: OutlineModel) => Promise<void>>(),
  loadSubplotBoard: vi.fn<(projectPath: string) => Promise<SubplotBoardStore>>(),
  saveSubplotBoard: vi.fn<(projectPath: string, store: SubplotBoardStore) => Promise<void>>(),
  loadTimeline: vi.fn<(projectPath: string) => Promise<TimelineFile>>(),
  upsertTimelineEntry: vi.fn(),
  saveTimelineCalendar: vi.fn(),
  deleteTimelineEntry: vi.fn<(projectPath: string, chapterNumber: number, event: string) => Promise<boolean>>(),
  loadCharacterStates: vi.fn<(projectPath: string) => Promise<CharacterStateStore>>(),
  saveCharacterStates: vi.fn<(projectPath: string, store: CharacterStateStore) => Promise<void>>(),
  recordCultivationBreakthrough: vi.fn(),
  realRecordCultivationBreakthrough: null as
    | null
    | ((
        character: CharacterState,
        milestone: { chapter: number; realm: string; stage?: string; note?: string },
        updatedAt: string,
      ) => CharacterState),
  loadResourceLedger: vi.fn<(projectPath: string) => Promise<ResourceLedgerStore>>(),
  saveResourceLedger: vi.fn<(projectPath: string, store: ResourceLedgerStore) => Promise<void>>(),
  loadForeshadowingTracker: vi.fn<(projectPath: string) => Promise<ForeshadowingStore>>(),
  storeBumpDataVersion: vi.fn<() => void>(),
  getWikiStorePort: vi.fn(),
}))

vi.mock("../planning/outline-model-store", () => ({
  loadOutlineModel: hoisted.loadOutlineModel,
  saveOutlineModel: hoisted.saveOutlineModel,
}))

vi.mock("../planning/subplot-board", () => ({
  loadSubplotBoard: hoisted.loadSubplotBoard,
  saveSubplotBoard: hoisted.saveSubplotBoard,
}))

vi.mock("../planning/timeline", () => ({
  loadTimeline: hoisted.loadTimeline,
  upsertTimelineEntry: hoisted.upsertTimelineEntry,
  saveTimelineCalendar: hoisted.saveTimelineCalendar,
  deleteTimelineEntry: hoisted.deleteTimelineEntry,
}))

vi.mock("../character/character-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-state")>()
  hoisted.realRecordCultivationBreakthrough = actual.recordCultivationBreakthrough
  hoisted.recordCultivationBreakthrough.mockImplementation(actual.recordCultivationBreakthrough)
  return {
    ...actual,
    loadCharacterStates: hoisted.loadCharacterStates,
    saveCharacterStates: hoisted.saveCharacterStates,
    recordCultivationBreakthrough: hoisted.recordCultivationBreakthrough,
  }
})

vi.mock("../memory/resource-ledger", () => ({
  loadResourceLedger: hoisted.loadResourceLedger,
  saveResourceLedger: hoisted.saveResourceLedger,
}))

vi.mock("../planning/foreshadowing-tracker", () => ({
  loadForeshadowingTracker: hoisted.loadForeshadowingTracker,
}))

vi.mock("../host-port", () => ({
  getWikiStorePort: hoisted.getWikiStorePort,
}))

import {
  PLANNING_STUDIO_ACTION_TIERS,
  createPlanningStudioTool,
} from "./main-control-steward-planning"

function makeBeat(overrides: Partial<OutlineSceneBeat> = {}): OutlineSceneBeat {
  return {
    id: "c1-b1",
    title: "破局入场",
    entryState: "身陷绝境",
    goal: "夺回令牌",
    keyChoice: "借刀杀人",
    consequence: "惊动长老",
    exitState: "携令脱身",
    sceneFunction: "hook",
    pov: "林舟",
    characters: ["林舟", "苏七"],
    targetWords: 1200,
    ...overrides,
  }
}

function makeChapter(chapter: number, overrides: Partial<OutlineModelChapter> = {}): OutlineModelChapter {
  return {
    id: `v01c${String(chapter).padStart(3, "0")}`,
    volume: 1,
    chapter,
    title: `第${chapter}章 风起`,
    pov: "林舟",
    arc: "初入宗门",
    entities: ["林舟"],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: `推进第${chapter}章主线`, scenes: [], emotion: "紧张" },
    updatedAt: "2026-12-12",
    ...overrides,
  }
}

function makeOutlineModel(chapters: OutlineModelChapter[]): OutlineModel {
  return {
    schemaVersion: 2,
    volumes: [
      {
        number: 1,
        title: "第一卷",
        arc: "风云初起",
        chapters,
      },
    ],
    updatedAt: "2026-12-12",
  }
}

function makeCharacter(overrides: Partial<CharacterState> = {}): CharacterState {
  return {
    characterName: "林舟",
    currentLocation: "青云宗",
    status: "轻伤",
    equipment: ["铁剑"],
    abilities: ["疾风步"],
    relationships: { 苏七: "盟友" },
    lastUpdatedChapter: 5,
    lastUpdatedAt: "2026-12-12",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.saveOutlineModel.mockResolvedValue(undefined)
  hoisted.saveSubplotBoard.mockResolvedValue(undefined)
  hoisted.saveCharacterStates.mockResolvedValue(undefined)
  hoisted.saveResourceLedger.mockResolvedValue(undefined)
  if (hoisted.realRecordCultivationBreakthrough) {
    hoisted.recordCultivationBreakthrough.mockImplementation(hoisted.realRecordCultivationBreakthrough)
  }
  hoisted.getWikiStorePort.mockReturnValue({
    getState: () => ({
      bumpDataVersion: hoisted.storeBumpDataVersion,
    }),
  })
})

describe("main-control-steward-planning · 权限矩阵与预览", () => {
  it("工具元信息完整，resolvePermission 在 standard 与 high_autonomy 模式下严守分级与整份覆写红线", () => {
    const stdTool = createPlanningStudioTool("/proj", "standard")
    const autoTool = createPlanningStudioTool("/proj", "high_autonomy")

    expect(stdTool.name).toBe("planning_studio")
    expect(stdTool.category).toBe("action")
    expect(stdTool.permission).toBe("confirm")
    expect(stdTool.parameters.action?.enum).toEqual(Object.keys(PLANNING_STUDIO_ACTION_TIERS))

    // 读动作在两种自主模式下均为 auto
    for (const readAction of [
      "list_scene_beats",
      "list_storylines",
      "list_chronicle_events",
      "inspect_state_ledger",
      "inspect_foreshadowing_board",
    ]) {
      expect(stdTool.resolvePermission?.({ action: readAction })).toBe("auto")
      expect(autoTool.resolvePermission?.({ action: readAction })).toBe("auto")
    }

    // 常规写：standard 为 confirm，high_autonomy 为 auto
    for (const writeAction of [
      "upsert_scene_beat",
      "upsert_storyline",
      "upsert_chronicle_event",
      "upsert_character_state",
    ]) {
      expect(stdTool.resolvePermission?.({ action: writeAction })).toBe("confirm")
      expect(autoTool.resolvePermission?.({ action: writeAction })).toBe("auto")
    }

    // 高影响整份覆写：即使在 high_autonomy 下仍强制 confirm
    expect(autoTool.resolvePermission?.({ action: "upsert_scene_beat", beats: [] })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "upsert_scene_beat", beats: [{}] })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "upsert_scene_beat", beats: "not-array" })).toBe("auto")

    expect(
      autoTool.resolvePermission?.({ action: "upsert_chronicle_event", calendar: { calendarName: "天元历" } }),
    ).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "upsert_chronicle_event", calendar: null })).toBe("auto")
    expect(autoTool.resolvePermission?.({ action: "upsert_chronicle_event", calendar: "string" })).toBe("auto")
    expect(autoTool.resolvePermission?.({ action: "upsert_chronicle_event", calendar: undefined })).toBe("auto")

    // 删除与破坏性参数、未知/空 action 永远 confirm
    for (const delAction of ["delete_scene_beat", "delete_storyline", "delete_chronicle_event"]) {
      expect(stdTool.resolvePermission?.({ action: delAction })).toBe("confirm")
      expect(autoTool.resolvePermission?.({ action: delAction })).toBe("confirm")
    }
    expect(autoTool.resolvePermission?.({ action: "upsert_storyline", mode: "replace" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "unknown_action" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: 123 })).toBe("confirm")
    expect(autoTool.resolvePermission?.({})).toBe("confirm")
  })

  it("generatePreview 准确区分常规写入与高危确认，并截断超长参数摘要", async () => {
    const tool = createPlanningStudioTool("/proj", "standard")

    const routinePreview = await tool.generatePreview?.({ action: "upsert_storyline", title: "暗线" })
    expect(routinePreview).toContain("常规写入")
    expect(routinePreview).toContain("planning_studio.upsert_storyline")

    const beatsBulkPreview = await tool.generatePreview?.({ action: "upsert_scene_beat", beats: [] })
    expect(beatsBulkPreview).toContain("高危确认")

    const calReplacePreview = await tool.generatePreview?.({
      action: "upsert_chronicle_event",
      calendar: { calendarName: "大周历" },
    })
    expect(calReplacePreview).toContain("高危确认")

    const calNullPreview = await tool.generatePreview?.({
      action: "upsert_chronicle_event",
      calendar: null,
      chapterNumber: 1,
      event: "开局",
    })
    expect(calNullPreview).toContain("常规写入")

    const delPreview = await tool.generatePreview?.({ action: "delete_scene_beat", chapterNumber: 1 })
    expect(delPreview).toContain("高危确认")

    const unknownPreview = await tool.generatePreview?.({ action: "bogus" })
    expect(unknownPreview).toContain("高危确认")
    expect(unknownPreview).toContain("planning_studio.bogus")

    const emptyPreview = await tool.generatePreview?.({ payload: "x".repeat(600) })
    expect(emptyPreview).toContain("高危确认")
    expect(emptyPreview).toContain("planning_studio.(未知)")
    expect(emptyPreview!.length).toBeLessThan(520)
  })
})

describe("main-control-steward-planning · 场景细纲（sceneBeats）", () => {
  it("list_scene_beats：空模型、超过 50 章截断、以及按章号数字/字符串筛选均正确", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    // 模型缺失
    hoisted.loadOutlineModel.mockResolvedValueOnce({ model: null, migratedFrom: null })
    const emptyRes = JSON.parse(await tool.execute({ action: "list_scene_beats" })) as {
      ok: boolean
      totalChapters: number
      chapters: unknown[]
    }
    expect(emptyRes).toEqual({ ok: true, totalChapters: 0, chapters: [] })

    // 3 章（含 sceneBeats 与缺失 sceneBeats），完整验证结构解析与非法章号回退
    const chapters = [
      makeChapter(1),
      makeChapter(2, { sceneBeats: [makeBeat()] }),
      makeChapter(3),
    ]
    hoisted.loadOutlineModel.mockResolvedValue({ model: makeOutlineModel(chapters), migratedFrom: null })

    const allRes = JSON.parse(await tool.execute({ action: "list_scene_beats" })) as {
      totalChapters: number
      chapters: Array<{ chapter: number; beats: OutlineSceneBeat[] }>
    }
    expect(allRes.totalChapters).toBe(3)
    expect(allRes.chapters).toHaveLength(3)
    expect(allRes.chapters[0]?.beats).toEqual([])
    expect(allRes.chapters[1]?.beats).toHaveLength(1)

    // 字符串与浮点章号归一
    const byStr = JSON.parse(
      await tool.execute({ action: "list_scene_beats", chapterNumber: " 2.8 " }),
    ) as { chapters: Array<{ chapter: number }> }
    expect(byStr.chapters.map((c) => c.chapter)).toEqual([2])

    // 非法章号（0 / 负数 / 空白 / 非数字 / NaN / 对象）降级为未筛选
    for (const badChapter of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, "", "   ", "0", "abc", true, {}]) {
      const fallbackRes = JSON.parse(
        await tool.execute({ action: "list_scene_beats", chapterNumber: badChapter }),
      ) as { chapters: unknown[] }
      expect(fallbackRes.chapters).toHaveLength(3)
    }

    // 超过 50 章时内部按前 50 章切片（第 51、52 章不进入输出）
    const manyChapters = Array.from({ length: 52 }, (_, idx) => makeChapter(idx + 1))
    hoisted.loadOutlineModel.mockResolvedValueOnce({ model: makeOutlineModel(manyChapters), migratedFrom: null })
    const slicedRaw = await tool.execute({ action: "list_scene_beats" })
    expect(slicedRaw).toContain('"totalChapters":52')
    expect(slicedRaw).not.toContain('"chapter":51')
  })

  it("upsert_scene_beat：参数校验、整章 beats 批量覆写与字段规范化", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "high_autonomy", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "upsert_scene_beat" })).toContain("正整数 chapterNumber")
    expect(await tool.execute({ action: "upsert_scene_beat", chapterNumber: 0 })).toContain("正整数 chapterNumber")

    // 空大纲模型下整章批量写入，包含非对象脏元素、有效/无效 sceneFunction、数组/字符串 characters、可选字段组合
    hoisted.loadOutlineModel.mockResolvedValueOnce({ model: null, migratedFrom: null })
    const bulkOut = JSON.parse(
      await tool.execute({
        action: "upsert_scene_beat",
        chapterNumber: 3.9,
        volumeNumber: 2,
        chapterTitle: "夜袭青云",
        pov: "林舟",
        chapterGoal: "拿到秘籍",
        beats: [
          null,
          "ignored-string",
          {
            id: "custom-b1",
            title: "潜入藏经阁",
            entryState: "夜色降临",
            goal: "避开巡逻",
            keyChoice: "走屋脊",
            consequence: "触发阵纹",
            exitState: "躲入暗室",
            sceneFunction: "cliffhanger",
            pov: "林舟",
            characters: "林舟, 苏七、陈墨\n陆青; ",
            targetWords: 1500,
          },
          {
            // 缺 id/title/pov/characters/targetWords，且 sceneFunction 非法
            sceneFunction: "invalid_fn",
            characters: ["  苏七 ", "", 999],
            targetWords: 0,
          },
          {
            // characters 为空列表，覆盖 bulk beats 无 characters 分支
            title: "独白场景",
            characters: [],
          },
        ],
      }),
    ) as { ok: boolean; chapterNumber: number; beatCount: number; beats: OutlineSceneBeat[] }

    expect(bulkOut.ok).toBe(true)
    expect(bulkOut.chapterNumber).toBe(3)
    expect(bulkOut.beatCount).toBe(3)
    expect(bulkOut.beats[0]).toMatchObject({
      id: "custom-b1",
      title: "潜入藏经阁",
      sceneFunction: "cliffhanger",
      pov: "林舟",
      characters: ["林舟", "苏七", "陈墨", "陆青"],
      targetWords: 1500,
    })
    expect(bulkOut.beats[1]).toMatchObject({
      title: "场景 2",
      sceneFunction: "escalation",
      characters: ["苏七"],
    })
    expect(bulkOut.beats[1]?.pov).toBeUndefined()
    expect(bulkOut.beats[1]?.targetWords).toBeUndefined()
    expect(bulkOut.beats[2]?.characters).toBeUndefined()
    expect(hoisted.saveOutlineModel).toHaveBeenCalledTimes(1)
    expect(bump).toHaveBeenCalledTimes(1)
  })

  it("upsert_scene_beat：单条新增（params.beat 与平铺参数）与更新已有节拍（保留/覆写字段）", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    // 1. 已有章节含两条 beat：部分字段更新第一条（通过 beatId），保留 prev 字段，第二条保持不变
    const b1 = makeBeat({ id: "b-1", sceneFunction: "turning", pov: "林舟", characters: ["林舟"], targetWords: 1000 })
    const b2 = makeBeat({ id: "b-2", title: "尾声" })
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(1, { volume: 2, title: "原章题", sceneBeats: [b1, b2] })]),
      migratedFrom: null,
    })

    const preserveOut = JSON.parse(
      await tool.execute({
        action: "upsert_scene_beat",
        chapterNumber: 1,
        beat: {
          beatId: "b-1",
          sceneFunction: "not_a_valid_fn",
        },
      }),
    ) as { beats: OutlineSceneBeat[] }

    expect(preserveOut.beats).toHaveLength(2)
    expect(preserveOut.beats[0]).toMatchObject({
      id: "b-1",
      title: b1.title,
      entryState: b1.entryState,
      goal: b1.goal,
      keyChoice: b1.keyChoice,
      consequence: b1.consequence,
      exitState: b1.exitState,
      sceneFunction: "turning",
      pov: "林舟",
      characters: ["林舟"],
      targetWords: 1000,
    })
    expect(preserveOut.beats[1]?.id).toBe("b-2")
    // 未传 deps 时应回落至 host-port store bumpDataVersion
    expect(hoisted.storeBumpDataVersion).toHaveBeenCalledTimes(1)

    // 2. 更新已有节拍（通过 id，且 prev 无可选字段、空文本字段），走全部新值覆写与第三兜底分支
    const bareBeat: OutlineSceneBeat = {
      id: "b-bare",
      title: "",
      entryState: "",
      goal: "",
      keyChoice: "",
      consequence: "",
      exitState: "",
      sceneFunction: "hook",
    }
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(2, { sceneBeats: [bareBeat] })]),
      migratedFrom: null,
    })
    const fallbackBareOut = JSON.parse(
      await tool.execute({
        action: "upsert_scene_beat",
        chapterNumber: 2,
        id: "b-bare",
        characters: 123,
      }),
    ) as { beats: OutlineSceneBeat[] }
    expect(fallbackBareOut.beats[0]?.title).toBe("场景 2")
    expect(fallbackBareOut.beats[0]?.pov).toBeUndefined()
    expect(fallbackBareOut.beats[0]?.characters).toBeUndefined()
    expect(fallbackBareOut.beats[0]?.targetWords).toBeUndefined()

    // 3. 在无既有 sceneBeats 的章节通过平铺参数新增（全字段覆盖 + 有效 sceneFunction + 默认章标题）
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(4, { title: "", sceneBeats: undefined })]),
      migratedFrom: null,
    })
    const appendFullOut = JSON.parse(
      await tool.execute({
        action: "upsert_scene_beat",
        chapterNumber: 4,
        title: "绝地反击",
        entryState: "重伤",
        goal: "反杀",
        keyChoice: "燃烧精血",
        consequence: "敌人溃退",
        exitState: "昏迷",
        sceneFunction: "payoff",
        pov: "苏七",
        characters: ["苏七"],
        targetWords: 1800,
      }),
    ) as { beats: OutlineSceneBeat[] }
    expect(appendFullOut.beats).toHaveLength(1)
    expect(appendFullOut.beats[0]).toMatchObject({
      title: "绝地反击",
      sceneFunction: "payoff",
      pov: "苏七",
      characters: ["苏七"],
      targetWords: 1800,
    })

    // 4. 新建章节且给出未命中 beatId + 无效 sceneFunction，验证兜底为 escalation
    hoisted.loadOutlineModel.mockResolvedValueOnce({ model: null, migratedFrom: null })
    const newMissIdOut = JSON.parse(
      await tool.execute({
        action: "upsert_scene_beat",
        chapterNumber: 9,
        beatId: "brand-new-id",
        sceneFunction: "unknown",
      }),
    ) as { beats: OutlineSceneBeat[] }
    expect(newMissIdOut.beats[0]?.id).toBe("brand-new-id")
    expect(newMissIdOut.beats[0]?.sceneFunction).toBe("escalation")
  })

  it("delete_scene_beat：参数校验、缺失模型/章节/节拍、单条删除与清空整章", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "standard", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "delete_scene_beat" })).toContain("正整数 chapterNumber")

    hoisted.loadOutlineModel.mockResolvedValueOnce({ model: null, migratedFrom: null })
    expect(await tool.execute({ action: "delete_scene_beat", chapterNumber: 1 })).toContain("未找到大纲模型")

    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(1)]),
      migratedFrom: null,
    })
    expect(await tool.execute({ action: "delete_scene_beat", chapterNumber: 99 })).toContain("未找到第 99 章")

    // 章节无 sceneBeats 且指定 beatId
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(1, { sceneBeats: undefined })]),
      migratedFrom: null,
    })
    expect(
      await tool.execute({ action: "delete_scene_beat", chapterNumber: 1, beatId: "missing" }),
    ).toContain('未找到 beatId="missing"')

    // 按 beatId 删除单条
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(1, { sceneBeats: [makeBeat({ id: "b1" }), makeBeat({ id: "b2" })] })]),
      migratedFrom: null,
    })
    const delOne = JSON.parse(
      await tool.execute({ action: "delete_scene_beat", chapterNumber: 1, beatId: "b1" }),
    ) as { ok: boolean; removedCount: number; remainingBeatCount: number }
    expect(delOne).toEqual({ ok: true, chapterNumber: 1, removedCount: 1, remainingBeatCount: 1 })

    // 按 id 别名删除单条
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(1, { sceneBeats: [makeBeat({ id: "b2" })] })]),
      migratedFrom: null,
    })
    const delById = JSON.parse(
      await tool.execute({ action: "delete_scene_beat", chapterNumber: 1, id: "b2" }),
    ) as { removedCount: number; remainingBeatCount: number }
    expect(delById.removedCount).toBe(1)
    expect(delById.remainingBeatCount).toBe(0)

    // 未传 beatId/id 时清空整章细纲
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: makeOutlineModel([makeChapter(1, { sceneBeats: [makeBeat({ id: "b1" }), makeBeat({ id: "b2" })] })]),
      migratedFrom: null,
    })
    const delAll = JSON.parse(await tool.execute({ action: "delete_scene_beat", chapterNumber: 1 })) as {
      removedCount: number
      remainingBeatCount: number
    }
    expect(delAll.removedCount).toBe(2)
    expect(delAll.remainingBeatCount).toBe(0)
    expect(bump).toHaveBeenCalledTimes(3)
  })
})

describe("main-control-steward-planning · 故事线（storylineStudio）", () => {
  it("list_storylines：汇总主线卷弧（含空模型、空章卷与标题兜底）并按状态筛选支线", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    hoisted.loadSubplotBoard.mockResolvedValue({
      items: [
        {
          id: "sp-1",
          title: "身世之谜",
          status: "active",
          startChapter: 1,
          relatedCharacters: ["林舟"],
          summary: "查明玉佩来源",
          progress: [],
          notes: "",
        },
        {
          id: "sp-2",
          title: "宗门试炼",
          status: "resolved",
          startChapter: 2,
          resolvedChapter: 8,
          relatedCharacters: [],
          summary: "夺得魁首",
          progress: ["完成"],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-12",
    })

    // 空大纲模型
    hoisted.loadOutlineModel.mockResolvedValueOnce({ model: null, migratedFrom: null })
    const noModel = JSON.parse(await tool.execute({ action: "list_storylines" })) as {
      mainArcCount: number
      subplotCount: number
    }
    expect(noModel.mainArcCount).toBe(0)
    expect(noModel.subplotCount).toBe(2)

    // 多卷边界（arc 非空 / arc 空但 title 非空 / 均空 + 空 chapters）+ 状态筛选
    hoisted.loadOutlineModel.mockResolvedValueOnce({
      model: {
        schemaVersion: 2,
        updatedAt: "2026-12-12",
        volumes: [
          { number: 1, title: "一卷", arc: "北境风云", chapters: [makeChapter(1), makeChapter(5)] },
          { number: 2, title: "南疆篇", arc: "   ", chapters: [] },
          { number: 3, title: "", arc: "", chapters: [] },
        ],
      },
      migratedFrom: null,
    })
    const filtered = JSON.parse(await tool.execute({ action: "list_storylines", status: "active" })) as {
      mainArcs: Array<{ title: string; startChapter: number; endChapter: number }>
      subplotCount: number
    }
    expect(filtered.mainArcs).toEqual([
      expect.objectContaining({ title: "北境风云", startChapter: 1, endChapter: 5 }),
      expect.objectContaining({ title: "南疆篇", startChapter: 0, endChapter: 0 }),
      expect.objectContaining({ title: "第3卷", startChapter: 0, endChapter: 0 }),
    ])
    expect(filtered.subplotCount).toBe(1)
  })

  it("upsert_storyline：参数校验、新建（默认与完整字段）、按 id/title 更新及无 title 未命中异常兜底", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "high_autonomy", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "upsert_storyline" })).toContain("需要 title 或已有支线 id")

    // 1. 最简新建（触发默认 id、status=active、startChapter=1、空数组与空串）
    hoisted.loadSubplotBoard.mockResolvedValueOnce({ items: [], lastUpdated: "2026-12-12" })
    const createdMin = JSON.parse(
      await tool.execute({ action: "upsert_storyline", title: "暗流涌动" }),
    ) as { mode: string; storyline: { id: string; status: string; startChapter: number; relatedCharacters: string[] } }
    expect(createdMin.mode).toBe("created")
    expect(createdMin.storyline.id).toMatch(/^subplot-/)
    expect(createdMin.storyline.status).toBe("active")
    expect(createdMin.storyline.startChapter).toBe(1)
    expect(createdMin.storyline.relatedCharacters).toEqual([])

    // 2. 完整字段新建（含自定义 id、progressNote、abandoned、lastSeenChapter 等）
    hoisted.loadSubplotBoard.mockResolvedValueOnce({ items: [], lastUpdated: "2026-12-12" })
    const createdFull = JSON.parse(
      await tool.execute({
        action: "upsert_storyline",
        id: "sp-custom",
        title: "血脉觉醒",
        status: "proposed",
        startChapter: 3,
        targetResolutionChapter: 20,
        resolvedChapter: 22,
        relatedCharacters: "林舟,苏七",
        summary: "灵根异变",
        progressNote: "初现征兆",
        notes: "待深化",
        abandoned: false,
        lastSeenChapter: 4,
      }),
    ) as {
      mode: string
      storyline: {
        id: string
        status: string
        targetResolutionChapter?: number
        resolvedChapter?: number
        abandoned?: boolean
        lastSeenChapter?: number
        progress: string[]
      }
    }
    expect(createdFull.mode).toBe("created")
    expect(createdFull.storyline).toMatchObject({
      id: "sp-custom",
      status: "proposed",
      targetResolutionChapter: 20,
      resolvedChapter: 22,
      abandoned: false,
      lastSeenChapter: 4,
      progress: ["初现征兆"],
    })

    // 3. 按 id 更新已有项（看板有 2 条以覆盖非匹配分支），省略所有可选字段验证完整继承 prev
    hoisted.loadSubplotBoard.mockResolvedValueOnce({
      items: [
        {
          id: "sp-1",
          title: "旧支线",
          status: "paused",
          startChapter: 5,
          targetResolutionChapter: 18,
          resolvedChapter: 19,
          relatedCharacters: ["林舟"],
          summary: "旧摘要",
          progress: ["阶段一"],
          notes: "旧备注",
          abandoned: true,
          lastSeenChapter: 11,
        },
        {
          id: "sp-other",
          title: "其他支线",
          status: "active",
          startChapter: 1,
          relatedCharacters: [],
          summary: "",
          progress: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-12",
    })
    const updatedPreserve = JSON.parse(
      await tool.execute({ action: "upsert_storyline", id: "sp-1", status: "bogus" }),
    ) as { mode: string; storyline: Record<string, unknown>; totalSubplots: number }
    expect(updatedPreserve.mode).toBe("updated")
    expect(updatedPreserve.totalSubplots).toBe(2)
    expect(updatedPreserve.storyline).toMatchObject({
      id: "sp-1",
      title: "旧支线",
      status: "paused",
      startChapter: 5,
      targetResolutionChapter: 18,
      resolvedChapter: 19,
      relatedCharacters: ["林舟"],
      summary: "旧摘要",
      progress: ["阶段一"],
      notes: "旧备注",
      abandoned: true,
      lastSeenChapter: 11,
    })

    // 4. 按 title 命中更新并覆写新值
    hoisted.loadSubplotBoard.mockResolvedValueOnce({
      items: [
        {
          id: "sp-by-title",
          title: "师门恩怨",
          status: "active",
          startChapter: 2,
          relatedCharacters: [],
          summary: "旧",
          progress: [],
          notes: "旧",
        },
      ],
      lastUpdated: "2026-12-12",
    })
    const updatedByTitle = JSON.parse(
      await tool.execute({
        action: "upsert_storyline",
        title: "师门恩怨",
        status: "resolved",
        relatedCharacters: ["陈墨"],
        progressNote: "恩怨了结",
        summary: "已完结",
        notes: "回收成功",
        abandoned: false,
        lastSeenChapter: 15,
      }),
    ) as { mode: string; storyline: { id: string; status: string; progress: string[] } }
    expect(updatedByTitle.mode).toBe("updated")
    expect(updatedByTitle.storyline.id).toBe("sp-by-title")
    expect(updatedByTitle.storyline.status).toBe("resolved")
    expect(updatedByTitle.storyline.progress).toEqual(["恩怨了结"])
    expect(bump).toHaveBeenCalledTimes(4)

    // 5. 仅传不存在的 id 且缺 title 时，当前实现 prev!.title 抛出并由外层 catch 兜底
    hoisted.loadSubplotBoard.mockResolvedValueOnce({ items: [], lastUpdated: "2026-12-12" })
    const missingIdNoTitle = await tool.execute({ action: "upsert_storyline", id: "non-existent" })
    expect(missingIdNoTitle).toContain("错误：planning_studio 执行失败")
  })

  it("delete_storyline：参数校验、未命中错误、按 id 删除与按 title 删除", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "standard", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "delete_storyline" })).toContain("需要 id 或 title")

    const sampleBoard: SubplotBoardStore = {
      items: [
        {
          id: "sp-1",
          title: "线一",
          status: "active",
          startChapter: 1,
          relatedCharacters: [],
          summary: "",
          progress: [],
          notes: "",
        },
        {
          id: "sp-2",
          title: "线二",
          status: "active",
          startChapter: 2,
          relatedCharacters: [],
          summary: "",
          progress: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-12",
    }

    hoisted.loadSubplotBoard.mockResolvedValueOnce(sampleBoard)
    expect(await tool.execute({ action: "delete_storyline", id: "nope" })).toContain("未找到匹配的支线")

    hoisted.loadSubplotBoard.mockResolvedValueOnce(sampleBoard)
    const delById = JSON.parse(await tool.execute({ action: "delete_storyline", id: "sp-1" })) as {
      ok: boolean
      deletedCount: number
      remainingSubplots: number
    }
    expect(delById).toEqual({ ok: true, deletedCount: 1, remainingSubplots: 1 })

    hoisted.loadSubplotBoard.mockResolvedValueOnce(sampleBoard)
    const delByTitle = JSON.parse(await tool.execute({ action: "delete_storyline", title: "线二" })) as {
      deletedCount: number
      remainingSubplots: number
    }
    expect(delByTitle).toEqual({ ok: true, deletedCount: 1, remainingSubplots: 1 })
    expect(bump).toHaveBeenCalledTimes(2)
  })
})

describe("main-control-steward-planning · 故事年表（storyChronicle）", () => {
  it("list_chronicle_events：排序、起止章与纪元筛选、以及 calendar 有/无场景", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    hoisted.loadTimeline.mockResolvedValueOnce({
      version: 1,
      serial: 3,
      updatedAt: "2026-12-12",
      entries: [
        { chapterNumber: 10, event: "决战", era: "天元" },
        { chapterNumber: 2, event: "拜师", era: "初元" },
        { chapterNumber: 5, event: "试炼", era: "天元" },
        { chapterNumber: 6, event: "无纪元事件" },
      ],
    })
    const filtered = JSON.parse(
      await tool.execute({
        action: "list_chronicle_events",
        fromChapter: 3,
        toChapter: 9,
        era: "天元",
      }),
    ) as { totalEntries: number; filteredCount: number; calendar: unknown; entries: Array<{ chapterNumber: number }> }
    expect(filtered.totalEntries).toBe(4)
    expect(filtered.filteredCount).toBe(1)
    expect(filtered.calendar).toBeNull()
    expect(filtered.entries[0]?.chapterNumber).toBe(5)

    // 保留 calendar 对象并验证全量排序
    const cal = {
      calendarName: "天元历",
      epochLabel: "天元元年",
      chapterUnitLabel: "章",
      anchors: [{ chapterNumber: 1, calendarDate: "天元元年春" }],
    }
    hoisted.loadTimeline.mockResolvedValueOnce({
      version: 1,
      serial: 4,
      updatedAt: "2026-12-12",
      calendar: cal,
      entries: [
        { chapterNumber: 8, event: "后事" },
        { chapterNumber: 1, event: "开篇" },
      ],
    })
    const allSorted = JSON.parse(await tool.execute({ action: "list_chronicle_events" })) as {
      calendar: typeof cal
      entries: Array<{ chapterNumber: number }>
    }
    expect(allSorted.calendar).toEqual(cal)
    expect(allSorted.entries.map((e) => e.chapterNumber)).toEqual([1, 8])
  })

  it("upsert_chronicle_event：自定义历法配置保存、事件校验与完整/最简事件写入", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "high_autonomy", { bumpDataVersion: bump })

    // 1. 历法配置（带有效锚点、缺章号锚点、空日期锚点、非对象脏元素）
    hoisted.saveTimelineCalendar.mockResolvedValueOnce({
      version: 1,
      serial: 1,
      updatedAt: "2026-12-12",
      entries: [],
      calendar: {
        calendarName: "大夏历",
        epochLabel: "开国元年",
        chapterUnitLabel: "回",
        anchors: [{ chapterNumber: 1, calendarDate: "元年春", era: "盛世", note: "起点" }],
      },
    })
    const calOut = JSON.parse(
      await tool.execute({
        action: "upsert_chronicle_event",
        calendar: {
          calendarName: "大夏历",
          epochLabel: "开国元年",
          chapterUnitLabel: "回",
          anchors: [
            null,
            "bad",
            { chapterNumber: 5, calendarDate: "五年秋", era: "乱世", note: "转折" },
            { calendarDate: "元年春" },
            { chapterNumber: 2, calendarDate: "   " },
          ],
        },
      }),
    ) as { ok: boolean; updated: string; calendar: unknown }
    expect(calOut.ok).toBe(true)
    expect(calOut.updated).toBe("calendar")
    expect(calOut.calendar).not.toBeNull()
    expect(hoisted.saveTimelineCalendar).toHaveBeenCalledWith("/proj", {
      calendarName: "大夏历",
      epochLabel: "开国元年",
      chapterUnitLabel: "回",
      anchors: [
        { chapterNumber: 5, calendarDate: "五年秋", era: "乱世", note: "转折" },
        { chapterNumber: 1, calendarDate: "元年春" },
      ],
    })

    // 2. 历法配置 anchors 非数组 + 返回无 calendar 兜底 null
    hoisted.saveTimelineCalendar.mockResolvedValueOnce({
      version: 1,
      serial: 2,
      updatedAt: "2026-12-12",
      entries: [{ chapterNumber: 1, event: "旧事件" }],
    })
    const calEmptyAnchors = JSON.parse(
      await tool.execute({
        action: "upsert_chronicle_event",
        calendar: { calendarName: "极简历", anchors: "not-array" },
      }),
    ) as { calendar: unknown; totalEntries: number }
    expect(calEmptyAnchors.calendar).toBeNull()
    expect(calEmptyAnchors.totalEntries).toBe(1)

    // 3. 普通事件参数校验
    expect(await tool.execute({ action: "upsert_chronicle_event", event: "缺章号" })).toContain("chapterNumber")
    expect(await tool.execute({ action: "upsert_chronicle_event", chapterNumber: 2 })).toContain("非空 event")

    // 4. 完整事件与最简事件写入
    hoisted.upsertTimelineEntry.mockResolvedValueOnce({
      version: 1,
      serial: 3,
      updatedAt: "2026-12-12",
      entries: [{ chapterNumber: 3, event: "宗门大比" }],
    })
    const fullEvt = JSON.parse(
      await tool.execute({
        action: "upsert_chronicle_event",
        chapterNumber: 3,
        event: "宗门大比",
        calendarLabel: "天元三年秋",
        era: "天元",
        importance: "turning_point",
      }),
    ) as { ok: boolean; totalEntries: number }
    expect(fullEvt.ok).toBe(true)
    expect(hoisted.upsertTimelineEntry).toHaveBeenCalledWith("/proj", {
      chapterNumber: 3,
      event: "宗门大比",
      calendarLabel: "天元三年秋",
      era: "天元",
      importance: "turning_point",
    })

    hoisted.upsertTimelineEntry.mockResolvedValueOnce({
      version: 1,
      serial: 4,
      updatedAt: "2026-12-12",
      entries: [],
    })
    await tool.execute({
      action: "upsert_chronicle_event",
      chapterNumber: 4,
      event: "日常休整",
      importance: "unknown_level",
    })
    expect(hoisted.upsertTimelineEntry).toHaveBeenLastCalledWith("/proj", {
      chapterNumber: 4,
      event: "日常休整",
    })
    expect(bump).toHaveBeenCalledTimes(4)
  })

  it("delete_chronicle_event：参数校验、未命中与成功删除", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "standard", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "delete_chronicle_event", chapterNumber: 1 })).toContain("chapterNumber 与 event")
    expect(await tool.execute({ action: "delete_chronicle_event", event: "某事" })).toContain("chapterNumber 与 event")

    hoisted.deleteTimelineEntry.mockResolvedValueOnce(false)
    expect(
      await tool.execute({ action: "delete_chronicle_event", chapterNumber: 5, event: "不存在" }),
    ).toContain("故事年表中未找到")

    hoisted.deleteTimelineEntry.mockResolvedValueOnce(true)
    const deleted = JSON.parse(
      await tool.execute({ action: "delete_chronicle_event", chapterNumber: 5, event: "破阵" }),
    ) as { ok: boolean; deleted: boolean; chapterNumber: number; event: string }
    expect(deleted).toEqual({ ok: true, deleted: true, chapterNumber: 5, event: "破阵" })
    expect(bump).toHaveBeenCalledTimes(1)
  })
})

describe("main-control-steward-planning · 状态账本与伏笔看板（stateLedger / foreshadowingMap）", () => {
  it("inspect_state_ledger：全量查询与按 characterName 模糊筛选角色/持有人/物品名", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    hoisted.loadCharacterStates.mockResolvedValue({
      characters: [makeCharacter({ characterName: "LinZhou" }), makeCharacter({ characterName: "苏七" })],
      lastUpdated: "2026-12-12",
    })
    hoisted.loadResourceLedger.mockResolvedValue({
      entries: [
        { item: "玄铁令", currentHolder: "LinZhou", acquiredChapter: 1, transferHistory: [] },
        { item: "LinZhou 秘录", currentHolder: "苏七", acquiredChapter: 2, transferHistory: [] },
        { item: "无关丹药", currentHolder: "陈墨", acquiredChapter: 3, transferHistory: [] },
      ],
      lastUpdated: "2026-12-12",
    })

    const allRes = JSON.parse(await tool.execute({ action: "inspect_state_ledger" })) as {
      totalCharacters: number
      totalResources: number
      characters: CharacterState[]
      resources: unknown[]
    }
    expect(allRes.totalCharacters).toBe(2)
    expect(allRes.totalResources).toBe(3)
    expect(allRes.characters).toHaveLength(2)
    expect(allRes.resources).toHaveLength(3)

    const filteredRes = JSON.parse(
      await tool.execute({ action: "inspect_state_ledger", characterName: "linzhou" }),
    ) as {
      characters: CharacterState[]
      resources: Array<{ item: string }>
    }
    expect(filteredRes.characters).toHaveLength(1)
    expect(filteredRes.resources.map((r) => r.item)).toEqual(["玄铁令", "LinZhou 秘录"])
  })

  it("upsert_character_state：校验、新建/继承更新、修炼突破与物品台账归属转移全分支", async () => {
    const bump = vi.fn()
    const tool = createPlanningStudioTool("/proj", "high_autonomy", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "upsert_character_state" })).toContain("非空 characterName")

    // 1. 新建角色（最简默认）
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "2026-12-12" })
    const minCharOut = JSON.parse(
      await tool.execute({ action: "upsert_character_state", characterName: "路人甲" }),
    ) as { ok: boolean; character: CharacterState; updatedItem?: string }
    expect(minCharOut.ok).toBe(true)
    expect(minCharOut.character).toMatchObject({
      characterName: "路人甲",
      currentLocation: "",
      status: "正常",
      equipment: [],
      abilities: [],
      relationships: {},
      lastUpdatedChapter: 1,
    })
    expect(minCharOut.updatedItem).toBeUndefined()

    // 2. 新建角色 + 完整修炼突破（含 stage/note/system/bottleneck/powerNote）+ 首次获得物品
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "2026-12-12" })
    hoisted.loadResourceLedger.mockResolvedValueOnce({ entries: [], lastUpdated: "2026-12-12" })
    const fullCharOut = JSON.parse(
      await tool.execute({
        action: "upsert_character_state",
        characterName: "林舟",
        chapterNumber: 8,
        currentLocation: "灵脉秘境",
        status: "闭关",
        equipment: "玄铁剑,护心镜",
        abilities: ["御剑术"],
        isAlive: true,
        deathChapter: 99,
        realm: "筑基期",
        stage: "初期",
        note: "渡劫成功",
        system: "灵脉修仙",
        bottleneck: "灵气不足",
        powerNote: "纯阳剑体",
        itemName: "灵石",
        itemBalance: 50,
        itemUnit: "枚",
      }),
    ) as { character: CharacterState; updatedItem?: string }
    expect(fullCharOut.updatedItem).toBe("灵石")
    expect(fullCharOut.character.cultivation).toMatchObject({
      realm: "筑基期",
      stage: "初期",
      system: "灵脉修仙",
      bottleneck: "灵气不足",
      powerNote: "纯阳剑体",
    })
    expect(hoisted.saveResourceLedger).toHaveBeenLastCalledWith(
      "/proj",
      expect.objectContaining({
        entries: [
          expect.objectContaining({
            item: "灵石",
            currentHolder: "林舟",
            acquiredChapter: 8,
            unit: "枚",
            currentBalance: 50,
            transferHistory: [
              expect.objectContaining({ fromHolder: "", toHolder: "林舟", kind: "gain", stockBalance: 50, unit: "枚" }),
            ],
          }),
        ],
      }),
    )

    // 3. 更新已有角色（store 含 2 人覆盖 map 两侧分支），继承 prev 的全部可选字段（含 emotion/cultivation/isAlive/deathChapter），
    //    并将其他角色的物品转移到当前角色（省略 itemUnit/itemBalance 继承 prevItem）
    hoisted.loadCharacterStates.mockResolvedValueOnce({
      characters: [
        makeCharacter({
          characterName: "林舟",
          lastUpdatedChapter: 12,
          emotion: { valence: 0.5, arousal: 0.4, dominance: 0.6 },
          cultivation: { realm: "筑基期", milestones: [] },
          isAlive: false,
          deathChapter: 12,
        }),
        makeCharacter({ characterName: "苏七" }),
      ],
      lastUpdated: "2026-12-12",
    })
    hoisted.loadResourceLedger.mockResolvedValueOnce({
      entries: [
        {
          item: "玄铁令",
          currentHolder: "苏七",
          acquiredChapter: 2,
          unit: "块",
          currentBalance: 1,
          transferHistory: [],
        },
        {
          item: "其他法宝",
          currentHolder: "陈墨",
          acquiredChapter: 1,
          transferHistory: [],
        },
      ],
      lastUpdated: "2026-12-12",
    })
    const transferOut = JSON.parse(
      await tool.execute({
        action: "upsert_character_state",
        characterName: "林舟",
        chapterNumber: 6,
        itemName: "玄铁令",
        itemBalance: Number.NaN,
      }),
    ) as { character: CharacterState; updatedItem?: string }
    expect(transferOut.character).toMatchObject({
      currentLocation: "青云宗",
      status: "轻伤",
      lastUpdatedChapter: 12,
      isAlive: false,
      deathChapter: 12,
      emotion: { valence: 0.5, arousal: 0.4, dominance: 0.6 },
    })
    expect(hoisted.saveResourceLedger).toHaveBeenLastCalledWith(
      "/proj",
      expect.objectContaining({
        entries: [
          expect.objectContaining({
            item: "玄铁令",
            currentHolder: "林舟",
            transferredFrom: "苏七",
            acquiredChapter: 2,
            unit: "块",
            currentBalance: 1,
            transferHistory: [expect.objectContaining({ fromHolder: "苏七", toHolder: "林舟", kind: "transfer" })],
          }),
          expect.objectContaining({ item: "其他法宝" }),
        ],
      }),
    )

    // 4. 仅传 realm（不传 stage/note/system/bottleneck/powerNote）+ 同持有人物品更新（不写 transferredFrom，且新物品无 unit/balance）
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "2026-12-12" })
    hoisted.loadResourceLedger.mockResolvedValueOnce({
      entries: [{ item: "铁剑", currentHolder: "陈墨", acquiredChapter: 1, transferHistory: [] }],
      lastUpdated: "2026-12-12",
    })
    const sameHolderOut = JSON.parse(
      await tool.execute({
        action: "upsert_character_state",
        characterName: "陈墨",
        chapterNumber: 5,
        realm: "金丹期",
        itemName: "铁剑",
      }),
    ) as { character: CharacterState }
    expect(sameHolderOut.character.cultivation?.realm).toBe("金丹期")
    const savedLedgerArg = hoisted.saveResourceLedger.mock.lastCall?.[1]
    expect(savedLedgerArg?.entries[0]?.transferredFrom).toBeUndefined()
    expect(savedLedgerArg?.entries[0]?.unit).toBeUndefined()
    expect(savedLedgerArg?.entries[0]?.currentBalance).toBeUndefined()

    // 5. 覆盖仅传 bottleneck、仅传 system（无 bottleneck/powerNote）以及 recordCultivationBreakthrough 未产出 cultivation 时的防御分支
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "2026-12-12" })
    await tool.execute({
      action: "upsert_character_state",
      characterName: "赵云",
      realm: "元婴期",
      bottleneck: "心魔",
    })
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "2026-12-12" })
    const onlySystemOut = JSON.parse(
      await tool.execute({
        action: "upsert_character_state",
        characterName: "孙六",
        realm: "元婴期",
        system: "古武体系",
      }),
    ) as { character: CharacterState }
    expect(onlySystemOut.character.cultivation?.system).toBe("古武体系")
    expect(onlySystemOut.character.cultivation?.bottleneck).toBeUndefined()
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "2026-12-12" })
    hoisted.recordCultivationBreakthrough.mockImplementationOnce((char: CharacterState) => ({
      ...char,
      cultivation: undefined,
    }))
    await tool.execute({
      action: "upsert_character_state",
      characterName: "钱五",
      realm: "化神期",
      powerNote: "无上剑意",
    })
    expect(bump).toHaveBeenCalledTimes(7)
  })

  it("inspect_foreshadowing_board：按 planted/advanced/resolved 统计并保留其余状态明细", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")
    hoisted.loadForeshadowingTracker.mockResolvedValueOnce({
      items: [
        {
          id: "f1",
          name: "残缺玉佩",
          description: "埋伏笔",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          relatedCharacters: ["林舟"],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "f2",
          name: "古阵铭文",
          description: "推进中",
          status: "advanced",
          plantedChapter: 2,
          advancedChapters: [5],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "f3",
          name: "叛徒线索",
          description: "已回收",
          status: "resolved",
          plantedChapter: 1,
          advancedChapters: [3],
          resolvedChapter: 6,
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "f4",
          name: "废弃支线伏笔",
          description: "废弃",
          status: "abandoned",
          plantedChapter: 2,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-12",
    })

    const out = JSON.parse(await tool.execute({ action: "inspect_foreshadowing_board" })) as {
      ok: boolean
      summary: { total: number; planted: number; advanced: number; resolved: number }
      items: unknown[]
    }
    expect(out.ok).toBe(true)
    expect(out.summary).toEqual({ total: 4, planted: 1, advanced: 1, resolved: 1 })
    expect(out.items).toHaveLength(4)
  })
})

describe("main-control-steward-planning · 未知 action 与异常捕获", () => {
  it("未知/空 action 返回中文错误，底层异常（Error 与非 Error）均被安全捕获且 host-port 异常不阻断写入", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    expect(await tool.execute({ action: "not_exists" })).toBe("错误：planning_studio 不支持的 action「not_exists」。")
    expect(await tool.execute({})).toBe("错误：planning_studio 不支持的 action「(空)」。")
    expect(await tool.execute({ action: "   " })).toBe("错误：planning_studio 不支持的 action「(空)」。")

    hoisted.loadOutlineModel.mockRejectedValueOnce(new Error("磁盘读取超时"))
    expect(await tool.execute({ action: "list_scene_beats" })).toBe("错误：planning_studio 执行失败 - 磁盘读取超时")

    hoisted.loadForeshadowingTracker.mockRejectedValueOnce("raw-failure")
    expect(await tool.execute({ action: "inspect_foreshadowing_board" })).toBe(
      "错误：planning_studio 执行失败 - raw-failure",
    )

    // host-port 未就绪时 tryBumpDataVersion 静默降级，不影响主流程返回
    hoisted.getWikiStorePort.mockImplementationOnce(() => {
      throw new Error("host-port not initialized")
    })
    hoisted.deleteTimelineEntry.mockResolvedValueOnce(true)
    const okRes = JSON.parse(
      await tool.execute({ action: "delete_chronicle_event", chapterNumber: 1, event: "开篇" }),
    ) as { ok: boolean }
    expect(okRes.ok).toBe(true)
  })
})

describe("main-control-steward-planning · Wave A 扩展筛选分页与时间切片", () => {
  it("list_scene_beats 支持 volume / fromChapter / toChapter / summaryOnly / 分页与冲突校验", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")
    const chapters = [
      makeChapter(1, { volume: 1, sceneBeats: [makeBeat({ id: "b1", title: "一" })] }),
      makeChapter(2, { volume: 1, sceneBeats: [makeBeat({ id: "b2", title: "二" })] }),
      makeChapter(3, { volume: 2, sceneBeats: [makeBeat({ id: "b3", title: "三" })] }),
      makeChapter(4, { volume: 2, sceneBeats: [makeBeat({ id: "b4", title: "四" })] }),
    ]
    hoisted.loadOutlineModel.mockResolvedValue({ model: makeOutlineModel(chapters), diagnostics: [] } as never)

    const summary = JSON.parse(
      await tool.execute({ action: "list_scene_beats", volume: 2, fromChapter: 3, toChapter: 4, summaryOnly: true, page: 1, limit: 1 }),
    ) as {
      ok: boolean
      totalChapters: number
      filteredTotal: number
      returnedCount: number
      summaryOnly: boolean
      pagination: { page: number; totalPages: number; hasMore: boolean; nextOffset: number | null }
      chapters: Array<{ chapter: number; beatTitles: string[]; beats?: unknown }>
    }
    expect(summary.ok).toBe(true)
    expect(summary.totalChapters).toBe(4)
    expect(summary.filteredTotal).toBe(2)
    expect(summary.returnedCount).toBe(1)
    expect(summary.summaryOnly).toBe(true)
    expect(summary.pagination.page).toBe(1)
    expect(summary.pagination.totalPages).toBe(2)
    expect(summary.pagination.hasMore).toBe(true)
    expect(summary.pagination.nextOffset).toBe(1)
    expect(summary.chapters[0]?.chapter).toBe(3)
    expect(summary.chapters[0]?.beatTitles).toEqual(["三"])
    expect(summary.chapters[0]?.beats).toBeUndefined()

    expect(await tool.execute({ action: "list_scene_beats", page: 1, offset: 0 })).toContain("参数冲突")
    expect(await tool.execute({ action: "list_scene_beats", fromChapter: 5, toChapter: 2 })).toContain("参数冲突")
  })

  it("inspect_state_ledger 支持 asOfChapter 时间切片过滤未来态", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")
    hoisted.loadCharacterStates.mockResolvedValue({
      lastUpdated: "2026-12-12",
      characters: [
        makeCharacter({
          characterName: "林舟",
          currentLocation: "未来仙域",
          lastUpdatedChapter: 12,
          chapterSnapshots: {
            "2": { chapterNumber: 2, currentLocation: "青云外门", status: "健康", equipment: [], abilities: [] },
            "12": { chapterNumber: 12, currentLocation: "未来仙域", status: "飞升", equipment: [], abilities: [] },
          },
        }),
      ],
    })
    hoisted.loadResourceLedger.mockResolvedValue({
      lastUpdated: "2026-12-12",
      entries: [
        {
          item: "灵石",
          canonicalKey: "stone",
          currentHolder: "林舟",
          acquiredChapter: 1,
          currentBalance: 900,
          lastAuditedChapter: 12,
          chapterBalances: {
            "2": { chapterNumber: 2, balance: 20, holder: "林舟" },
            "12": { chapterNumber: 12, balance: 900, holder: "林舟" },
          },
          transferHistory: [{ fromChapter: 2, fromHolder: "", toHolder: "林舟", kind: "stock", stockBalance: 20 }],
        },
      ],
    })
    hoisted.loadForeshadowingTracker.mockResolvedValue({ lastUpdated: "2026-12-12", items: [] })

    const out = JSON.parse(await tool.execute({ action: "inspect_state_ledger", asOfChapter: 5 })) as {
      ok: boolean
      asOfChapter: number
      characters: Array<{ currentLocation: string; lastUpdatedChapter: number }>
      resources: Array<{ currentBalance?: number }>
    }
    expect(out.ok).toBe(true)
    expect(out.asOfChapter).toBe(5)
    expect(out.characters[0]?.currentLocation).toBe("青云外门")
    expect(out.characters[0]?.lastUpdatedChapter).toBe(2)
    expect(out.resources[0]?.currentBalance).toBe(20)
  })

  it("Wave A 覆盖 string 数字参数、仅裁剪资源未来态与 list_scene_beats 全分页/错误分支", async () => {
    const tool = createPlanningStudioTool("/proj", "high_autonomy")

    // 1. inspect_state_ledger 字符串 asOfChapter
    hoisted.loadCharacterStates.mockResolvedValueOnce({ lastUpdated: "2026-12-12", characters: [] })
    hoisted.loadResourceLedger.mockResolvedValueOnce({ lastUpdated: "2026-12-12", entries: [] })
    hoisted.loadForeshadowingTracker.mockResolvedValueOnce({ lastUpdated: "2026-12-12", items: [] })
    const ledgerOut = JSON.parse(await tool.execute({ action: "inspect_state_ledger", asOfChapter: "3" })) as {
      ok: boolean
      asOfChapter: number
    }
    expect(ledgerOut.ok).toBe(true)
    expect(ledgerOut.asOfChapter).toBe(3)

    // 2. upsert_character_state 不传 itemName，仅传入 pruneFutureAfterChapter + canonicalKey 裁剪未来资源态
    hoisted.loadCharacterStates.mockResolvedValueOnce({ lastUpdated: "2026-12-12", characters: [] })
    hoisted.loadResourceLedger.mockResolvedValueOnce({
      lastUpdated: "2026-12-12",
      entries: [
        {
          item: "银票",
          canonicalKey: "silvernote",
          currentHolder: "王府",
          acquiredChapter: 1,
          currentBalance: 500,
          chapterBalances: {
            "2": { chapterNumber: 2, balance: 100, holder: "林舟" },
            "9": { chapterNumber: 9, balance: 500, holder: "王府" },
          },
          transferHistory: [
            { fromChapter: 2, fromHolder: "", toHolder: "林舟", kind: "gain", stockBalance: 100 },
            { fromChapter: 9, fromHolder: "林舟", toHolder: "王府", kind: "transfer", stockBalance: 500 },
          ],
        },
      ],
    })
    const pruneOut = JSON.parse(
      await tool.execute({
        action: "upsert_character_state",
        characterName: "林舟",
        chapterNumber: 3,
        canonicalKey: "silver_note",
        pruneFutureAfterChapter: 3,
      }),
    ) as { ok: boolean; prunedFutureResources: number }
    expect(pruneOut.ok).toBe(true)
    expect(pruneOut.prunedFutureResources).toBeGreaterThan(0)
    expect(hoisted.saveResourceLedger).toHaveBeenCalled()

    // 3. list_scene_beats：string offset/limit、volume/fromChapter/toChapter/summaryOnly、hasMore 分页及 fromChapter > toChapter 报错
    hoisted.loadOutlineModel.mockResolvedValue({
      model: makeOutlineModel([
        makeChapter(1, { volume: 1, sceneBeats: [makeBeat({ id: "s1", title: "序" })] }),
        makeChapter(2, { volume: 1, sceneBeats: [makeBeat({ id: "s2", title: "起" })] }),
        makeChapter(3, { volume: 2, sceneBeats: [makeBeat({ id: "s3", title: "承" })] }),
      ]),
      diagnostics: [],
    } as never)
    const pageOut = JSON.parse(
      await tool.execute({
        action: "list_scene_beats",
        volume: 1,
        fromChapter: "1",
        toChapter: "2",
        summaryOnly: true,
        offset: "0",
        limit: "1",
      }),
    ) as {
      ok: boolean
      pagination: { hasMore: boolean; nextOffset: number | null }
      chapters: Array<{ chapter: number; beats?: unknown }>
    }
    expect(pageOut.ok).toBe(true)
    expect(pageOut.pagination.hasMore).toBe(true)
    expect(pageOut.pagination.nextOffset).toBe(1)
    expect(pageOut.chapters).toHaveLength(1)
    expect(pageOut.chapters[0]?.beats).toBeUndefined()

    const badRange = await tool.execute({
      action: "list_scene_beats",
      fromChapter: 5,
      toChapter: 2,
    })
    expect(badRange).toContain("参数冲突")

    // 4. inspect_state_ledger：dedupeCanonical=false 且无 asOfChapter（命中 asOfChapter ?? null）
    hoisted.loadCharacterStates.mockResolvedValueOnce({ lastUpdated: "2026-12-12", characters: [] })
    hoisted.loadResourceLedger.mockResolvedValueOnce({ lastUpdated: "2026-12-12", entries: [] })
    hoisted.loadForeshadowingTracker.mockResolvedValueOnce({ lastUpdated: "2026-12-12", items: [] })
    const noAsOfOut = JSON.parse(
      await tool.execute({ action: "inspect_state_ledger", dedupeCanonical: false }),
    ) as { ok: boolean; asOfChapter: number | null; dedupeCanonical: boolean }
    expect(noAsOfOut.ok).toBe(true)
    expect(noAsOfOut.asOfChapter).toBeNull()
    expect(noAsOfOut.dedupeCanonical).toBe(false)

    // 5. upsert_chronicle_event：不传 eventKey 且传入非法 importance
    hoisted.upsertTimelineEntry.mockResolvedValueOnce({
      version: 1,
      serial: 10,
      updatedAt: "2026-12-12",
      entries: [{ chapterNumber: 7, event: "无键事件" }],
    })
    const noKeyEvt = JSON.parse(
      await tool.execute({
        action: "upsert_chronicle_event",
        chapterNumber: 7,
        event: "无键事件",
        importance: "invalid_importance",
      }),
    ) as { ok: boolean; eventKey?: string }
    expect(noKeyEvt.ok).toBe(true)
    expect(noKeyEvt.eventKey).toBeUndefined()

    // 6. upsert_character_state：传入 itemName + 非数字 itemBalance + itemUnit + note
    hoisted.loadCharacterStates.mockResolvedValueOnce({ lastUpdated: "2026-12-12", characters: [] })
    hoisted.loadResourceLedger.mockResolvedValueOnce({ lastUpdated: "2026-12-12", entries: [] })
    const nonNumericBal = JSON.parse(
      await tool.execute({
        action: "upsert_character_state",
        characterName: "林舟",
        chapterNumber: 4,
        itemName: "银两",
        itemBalance: "not-a-number",
        itemUnit: "两",
        note: "盘点备注",
      }),
    ) as { ok: boolean; updatedItem?: string; canonicalKey?: string }
    expect(nonNumericBal.ok).toBe(true)
    expect(nonNumericBal.updatedItem).toBe("银两")
    expect(nonNumericBal.canonicalKey).toBe("银两")
  })
})
