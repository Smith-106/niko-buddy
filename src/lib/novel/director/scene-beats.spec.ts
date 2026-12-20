// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  computeOutlineModelDigest,
  emptyOutlineModel,
  validateOutlineModel,
  type OutlineModel,
} from "../planning/outline-model"
import {
  assessBeatSheetCompleteness,
  createEmptySceneBeat,
  formatSceneBeatsForContext,
  syncProseScenesFromBeats,
  upsertChapterSceneBeats,
  validateOutlineSceneBeats,
  type OutlineSceneBeat,
} from "./scene-beats"
import {
  characterStatesToContextText,
  isCultivationGenre,
  recordCultivationBreakthrough,
  type CharacterState,
} from "../character/character-state"

function makeCompleteBeat(overrides: Partial<OutlineSceneBeat> = {}): OutlineSceneBeat {
  return {
    id: "beat-c1-1-aaaa",
    title: "外门演武场试剑",
    entryState: "林渊刚拿到残缺木剑，被同门嘲讽",
    goal: "保住外门弟子名额",
    keyChoice: "主动挑战排名前十的赵虎",
    consequence: "剑气失控震碎石碑，引起长老注目",
    exitState: "保住名额但被执法堂盯上",
    sceneFunction: "cliffhanger",
    pov: "林渊",
    characters: ["林渊", "赵虎"],
    targetWords: 1200,
    ...overrides,
  }
}

describe("scene-beats 6 要素数据契约与纯函数", () => {
  it("sceneBeats 缺省 undefined 时与既有 v2 OutlineModel digest 字节级一致", async () => {
    const legacyModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-11",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "崛起",
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "开端",
              pov: "林渊",
              arc: "入宗",
              entities: ["林渊"],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "入宗测试", scenes: ["试剑"], emotion: "紧绷" },
              updatedAt: "2026-12-11",
            },
          ],
        },
      ],
    }

    const withUndefinedBeats: OutlineModel = {
      ...legacyModel,
      volumes: legacyModel.volumes.map((v) => ({
        ...v,
        chapters: v.chapters.map((c) => ({ ...c, sceneBeats: undefined })),
      })),
    }

    const digestLegacy = await computeOutlineModelDigest(legacyModel)
    const digestUndef = await computeOutlineModelDigest(withUndefinedBeats)
    expect(digestUndef).toBe(digestLegacy)

    const updated = upsertChapterSceneBeats(legacyModel, {
      volume: 1,
      chapter: 1,
      title: "开端",
      beats: [makeCompleteBeat()],
      updatedAt: "2026-12-11",
    })
    expect(await computeOutlineModelDigest(updated)).not.toBe(digestLegacy)
    expect(validateOutlineModel(updated).ok).toBe(true)
  })

  it("validateOutlineSceneBeats 准确拦截重复 id、非法 sceneFunction 与非法 targetWords", () => {
    const valid = [makeCompleteBeat()]
    expect(validateOutlineSceneBeats(valid, "ch1")).toEqual([])

    const duplicate = [makeCompleteBeat({ id: "dup" }), makeCompleteBeat({ id: "dup" })]
    expect(validateOutlineSceneBeats(duplicate, "ch1").some((i) => i.includes("重复"))).toBe(true)

    const badFn = [{ ...makeCompleteBeat(), sceneFunction: "unknown_fn" }]
    expect(validateOutlineSceneBeats(badFn, "ch1").some((i) => i.includes("sceneFunction"))).toBe(true)

    const badWords = [{ ...makeCompleteBeat(), targetWords: -50 }]
    expect(validateOutlineSceneBeats(badWords, "ch1").some((i) => i.includes("targetWords"))).toBe(true)

    expect(validateOutlineSceneBeats("not-array", "ch1")).toHaveLength(1)
  })

  it("assessBeatSheetCompleteness 检测空态、缺项、缺少章尾留钩与衔接断层", () => {
    const emptyRes = assessBeatSheetCompleteness([])
    expect(emptyRes.beatCount).toBe(0)
    expect(emptyRes.diagnostics[0]?.code).toBe("empty")

    const partialBeats: OutlineSceneBeat[] = [
      { ...createEmptySceneBeat(1, 0, "hook", "开场"), entryState: "雨夜", goal: "潜入" },
      { ...createEmptySceneBeat(1, 1, "escalation", "升级"), goal: "夺剑" },
    ]
    const partialRes = assessBeatSheetCompleteness(partialBeats)
    expect(partialRes.filledRatio).toBe(0.3)
    expect(partialRes.diagnostics.some((d) => d.code === "missing_core_field")).toBe(true)
    expect(partialRes.diagnostics.some((d) => d.code === "weak_transition")).toBe(true)
    expect(partialRes.diagnostics.some((d) => d.code === "missing_cliffhanger")).toBe(true)

    const healthyRes = assessBeatSheetCompleteness([makeCompleteBeat()])
    expect(healthyRes.filledRatio).toBe(1)
    expect(healthyRes.completeBeatCount).toBe(1)
    expect(healthyRes.totalTargetWords).toBe(1200)
    expect(healthyRes.diagnostics).toEqual([])
  })

  it("syncProseScenesFromBeats 与 formatSceneBeatsForContext 输出结构化摘要与上下文块", () => {
    const beats = [makeCompleteBeat()]
    const scenes = syncProseScenesFromBeats(beats)
    expect(scenes).toHaveLength(1)
    expect(scenes[0]).toContain("[章尾留钩] 外门演武场试剑")
    expect(scenes[0]).toContain("保住外门弟子名额")

    const block = formatSceneBeatsForContext(1, "初露锋芒", beats)
    expect(block).toContain("【第1章 场景细纲（6要素节拍）】（初露锋芒）")
    expect(block).toContain("视角:林渊")
    expect(block).toContain("约1200字")
    expect(block).toContain("关键选择：主动挑战排名前十的赵虎")
    expect(formatSceneBeatsForContext(1, "空章", [])).toBe("")
  })

  it("upsertChapterSceneBeats 支持新建卷章、更新现有章并在清空 beats 时移除可选字段", () => {
    const base = emptyOutlineModel("2026-12-11")
    const added = upsertChapterSceneBeats(base, {
      volume: 1,
      chapter: 2,
      title: "夜探藏经阁",
      pov: "苏七",
      goal: "盗取残卷",
      beats: [makeCompleteBeat()],
      updatedAt: "2026-12-11",
    })
    const ch2 = added.volumes[0]?.chapters[0]
    expect(ch2?.id).toBe("v01c002")
    expect(ch2?.pov).toBe("苏七")
    expect(ch2?.prose.scenes).toHaveLength(1)
    expect(ch2?.sceneBeats).toHaveLength(1)

    const cleared = upsertChapterSceneBeats(added, {
      volume: 1,
      chapter: 2,
      title: "夜探藏经阁",
      beats: [],
      updatedAt: "2026-12-12",
    })
    expect(cleared.volumes[0]?.chapters[0]?.sceneBeats).toBeUndefined()
  })
})

describe("character-state 修炼进度可选扩展契约", () => {
  const baseChar: CharacterState = {
    characterName: "林渊",
    currentLocation: "青云宗",
    status: "重伤初愈",
    equipment: ["青霜剑"],
    abilities: ["御剑术"],
    relationships: {},
    lastUpdatedChapter: 5,
    lastUpdatedAt: "2026-12-11",
  }

  it("isCultivationGenre 按题材与已有修炼数据智能开关", () => {
    expect(isCultivationGenre("xianxia", [baseChar])).toBe(true)
    expect(isCultivationGenre("都市言情", [baseChar], "仙侠修真")).toBe(true)
    expect(isCultivationGenre("urban_romance", [baseChar])).toBe(false)
    expect(
      isCultivationGenre("urban_romance", [{ ...baseChar, cultivation: { realm: "筑基", milestones: [] } }]),
    ).toBe(true)
  })

  it("recordCultivationBreakthrough 不可变记录突破链并按章节排序；无 cultivation 时上下文文本零变化", () => {
    const textWithout = characterStatesToContextText({ lastUpdated: "2026-12-11", characters: [baseChar] })
    expect(textWithout).not.toContain("境界：")

    const step1 = recordCultivationBreakthrough(baseChar, { chapter: 12, realm: "筑基", stage: "初期" }, "2026-12-11")
    const step2 = recordCultivationBreakthrough(step1, { chapter: 6, realm: "炼气", stage: "圆满" }, "2026-12-12")
    expect(step2.cultivation?.realm).toBe("筑基")
    expect(step2.cultivation?.stage).toBe("初期")
    expect(step2.cultivation?.milestones?.map((m) => m.chapter)).toEqual([6, 12])
    expect(step2.lastUpdatedChapter).toBe(12)

    const textWith = characterStatesToContextText({ lastUpdated: "2026-12-12", characters: [step2] })
    expect(textWith).toContain("境界：筑基（初期）")

    // 新突破省略 stage 时不得泄漏旧小阶（如「初期」）到新大境界
    const step3 = recordCultivationBreakthrough(step2, { chapter: 30, realm: "金丹" }, "2026-12-13")
    expect(step3.cultivation?.realm).toBe("金丹")
    expect(step3.cultivation?.stage).toBeUndefined()
  })
})
