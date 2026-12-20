// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { emptyOutlineModel, validateOutlineModel, type OutlineModel, type OutlineSceneBeat, type SceneBeatFunction } from "@/lib/novel/director"
import {
  assessBeatSheetCompleteness,
  createEmptySceneBeat,
  createSceneBeatId,
  formatSceneBeatsForContext,
  normalizeSceneBeat,
  syncProseScenesFromBeats,
  upsertChapterSceneBeats,
  validateOutlineSceneBeats,
} from "@/lib/novel/director/scene-beats"
import {
  buildBeatChapterSummaries,
  buildFourBeatTemplate,
  duplicateSceneBeat,
  filterBeatChapterSummaries,
  mergeImportedOutlinePreservingBeats,
  removeSceneBeat,
  reorderSceneBeats,
  splitCharacterNames,
  updateSceneBeatAt,
  type DiskChapterMeta,
} from "./scene-beats-model"
import { SceneBeatCard } from "./scene-beats-card"
import { SceneBeatsView } from "./scene-beats-view"

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试长篇", path: "/book" } as { id: string; name: string; path: string } | null,
  dataVersion: 1,
  bumpDataVersion: vi.fn(),
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  findChapterFileByNumber: vi.fn<(projectPath: string, chapter: number) => Promise<string | null>>(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      project: mocks.project,
      dataVersion: mocks.dataVersion,
      bumpDataVersion: mocks.bumpDataVersion,
      setSelectedFile: mocks.setSelectedFile,
      setActiveView: mocks.setActiveView,
    }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (path: string) => mocks.listDirectory(path),
    readFile: (path: string) => mocks.readFile(path),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (projectPath: string, chapter: number) =>
      mocks.findChapterFileByNumber(projectPath, chapter),
  }
})

function makeBeat(overrides: Partial<OutlineSceneBeat> = {}): OutlineSceneBeat {
  return {
    id: "beat-1",
    title: "山门遇阻",
    entryState: "林渊抵达山门",
    goal: "交出推荐信入宗",
    keyChoice: "典当玉佩换取通行",
    consequence: "获准入宗但被暗中盯梢",
    exitState: "踏入外门广场",
    sceneFunction: "cliffhanger",
    pov: "林渊",
    characters: ["林渊", "守门弟子"],
    targetWords: 800,
    ...overrides,
  }
}

function makeOutline(overrides: Partial<OutlineModel> = {}): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-11",
    volumes: [
      {
        number: 1,
        title: "第一卷",
        arc: "入门试炼",
        chapters: [
          {
            id: "v01c001",
            volume: 1,
            chapter: 1,
            title: "雨夜入宗",
            pov: "林渊",
            arc: "起势",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "通过外门入门考", scenes: [], emotion: "紧张" },
            sceneBeats: [makeBeat()],
            updatedAt: "2026-12-11",
          },
          {
            id: "v01c002",
            volume: 1,
            chapter: 2,
            title: "藏经阁试剑",
            pov: "苏七",
            arc: "起势",
            entities: ["苏七"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: ["既有简纲"], emotion: "" },
            updatedAt: "2026-12-11",
          },
        ],
      },
    ],
    ...overrides,
  }
}

describe("lib/novel/scene-beats 完整分支覆盖", () => {
  it("createSceneBeatId、createEmptySceneBeat 与 normalizeSceneBeat 处理各类边界值", () => {
    const id = createSceneBeatId(3, 0)
    expect(id).toMatch(/^beat-c3-1-[a-z0-9]+$/)

    const defEmpty = createEmptySceneBeat(2, 1)
    expect(defEmpty.sceneFunction).toBe("escalation")
    expect(defEmpty.title).toBe("")
    expect(defEmpty.characters).toEqual([])

    const customEmpty = createEmptySceneBeat(2, 2, "payoff", "高潮")
    expect(customEmpty.sceneFunction).toBe("payoff")
    expect(customEmpty.title).toBe("高潮")

    const normalized = normalizeSceneBeat({
      id: "  b1  ",
      title: " 标题 ",
      entryState: " 入场 ",
      goal: " 目标 ",
      keyChoice: " 抉择 ",
      consequence: " 后果 ",
      exitState: " 退场 ",
      sceneFunction: "invalid_fn" as unknown as SceneBeatFunction,
      pov: "  林渊  ",
      characters: [" 林渊 ", "", "林渊", "苏七"],
      targetWords: 850.6,
    })
    expect(normalized).toEqual({
      id: "b1",
      title: "标题",
      entryState: "入场",
      goal: "目标",
      keyChoice: "抉择",
      consequence: "后果",
      exitState: "退场",
      sceneFunction: "escalation",
      pov: "林渊",
      characters: ["林渊", "苏七"],
      targetWords: 851,
    })

    const stripped = normalizeSceneBeat({
      id: "b2",
      title: "",
      entryState: "",
      goal: "",
      keyChoice: "",
      consequence: "",
      exitState: "",
      sceneFunction: "hook",
      pov: "   ",
      characters: ["  "],
      targetWords: -10,
    })
    expect(stripped.pov).toBeUndefined()
    expect(stripped.characters).toBeUndefined()
    expect(stripped.targetWords).toBeUndefined()

    const noChars = normalizeSceneBeat({
      ...stripped,
      characters: undefined,
      targetWords: Number.NaN,
    })
    expect(noChars.characters).toBeUndefined()
    expect(noChars.targetWords).toBeUndefined()
  })

  it("validateOutlineSceneBeats 拦截全部非法形状与字段类型错误", () => {
    expect(validateOutlineSceneBeats(null, "ch1")).toEqual(["ch1 的 sceneBeats 必须是数组"])
    expect(validateOutlineSceneBeats({}, "ch1")).toEqual(["ch1 的 sceneBeats 必须是数组"])

    const issues = validateOutlineSceneBeats(
      [
        null,
        [],
        {
          id: "   ",
          title: 1,
          entryState: 2,
          goal: 3,
          keyChoice: 4,
          consequence: 5,
          exitState: 6,
          sceneFunction: "bad",
          pov: 99,
          characters: ["ok", 123],
          targetWords: 0,
        },
        {
          ...makeBeat({ id: "dup" }),
          characters: "not-array",
          targetWords: Number.POSITIVE_INFINITY,
        },
        {
          ...makeBeat({ id: "dup" }),
          targetWords: "800",
        },
      ],
      "v1c1",
    )
    expect(issues.some((i) => i.includes("必须是对象"))).toBe(true)
    expect(issues.some((i) => i.includes(".id 必须是非空字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".title 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".entryState 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".goal 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".keyChoice 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".consequence 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".exitState 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".sceneFunction 非法"))).toBe(true)
    expect(issues.some((i) => i.includes(".pov 必须是字符串"))).toBe(true)
    expect(issues.some((i) => i.includes(".characters 必须是 string[]"))).toBe(true)
    expect(issues.some((i) => i.includes(".targetWords 必须是正数"))).toBe(true)
    expect(issues.some((i) => i.includes(".id 重复：dup"))).toBe(true)

    expect(validateOutlineSceneBeats([makeBeat()], "v1c1")).toEqual([])
  })

  it("syncProseScenesFromBeats 与 formatSceneBeatsForContext 覆盖缺省标题、空核心与可选元数据", () => {
    const bareBeat: OutlineSceneBeat = {
      id: "b-bare",
      title: "",
      entryState: "",
      goal: "",
      keyChoice: "",
      consequence: "",
      exitState: "",
      sceneFunction: "unknown_custom" as unknown as SceneBeatFunction,
    }
    const scenes = syncProseScenesFromBeats([bareBeat, makeBeat({ sceneFunction: "transition" })])
    expect(scenes[0]).toBe("[unknown_custom] 场景1")
    expect(scenes[1]).toContain("[承上启下] 山门遇阻：交出推荐信入宗 → 典当玉佩换取通行 → 获准入宗但被暗中盯梢")

    expect(formatSceneBeatsForContext(1, "", [])).toBe("")
    const minimalCtx = formatSceneBeatsForContext(2, "   ", [bareBeat])
    expect(minimalCtx).toBe("【第2章 场景细纲（6要素节拍）】\n场景 1（压迫升级）")

    const fullCtx = formatSceneBeatsForContext(3, "破局", [makeBeat({ sceneFunction: "foreshadow" })])
    expect(fullCtx).toContain("【第3章 场景细纲（6要素节拍）】（破局）")
    expect(fullCtx).toContain("伏笔埋设 | 视角:林渊 | 出场:林渊、守门弟子 | 约800字")
    expect(fullCtx).toContain("- 进入状态：林渊抵达山门")
    expect(fullCtx).toContain("- 退出状态：踏入外门广场")
  })

  it("assessBeatSheetCompleteness 覆盖空表、部分缺项、衔接断层、payoff 收尾与无留钩", () => {
    const emptyRes = assessBeatSheetCompleteness([])
    expect(emptyRes.diagnostics).toEqual([{ code: "empty" }])

    const payoffHealthy = assessBeatSheetCompleteness([makeBeat({ sceneFunction: "payoff" })])
    expect(payoffHealthy.diagnostics).toEqual([])
    expect(payoffHealthy.completeBeatCount).toBe(1)
    expect(payoffHealthy.totalTargetWords).toBe(800)

    const gapBeats: OutlineSceneBeat[] = [
      makeBeat({ id: "b1", exitState: "", sceneFunction: "hook", targetWords: 0 }),
      makeBeat({ id: "b2", entryState: "", goal: "", sceneFunction: "turning", targetWords: undefined }),
    ]
    const gapRes = assessBeatSheetCompleteness(gapBeats)
    expect(gapRes.diagnostics.map((d) => d.code)).toEqual([
      "missing_core_field",
      "missing_core_field",
      "weak_transition",
      "missing_cliffhanger",
    ])
    expect(gapRes.totalTargetWords).toBe(0)
  })

  it("upsertChapterSceneBeats 覆盖新建卷、已有卷新建章、更新既有章、空标题与清空 beats", () => {
    const base = emptyOutlineModel("2026-12-10")
    const v2 = upsertChapterSceneBeats(base, {
      volume: 2.9,
      chapter: 5.4,
      title: "   ",
      beats: [],
      updatedAt: "2026-12-11",
    })
    expect(v2.volumes[0]?.number).toBe(2)
    expect(v2.volumes[0]?.chapters[0]?.title).toBe("第5.4章")
    expect(v2.volumes[0]?.chapters[0]?.sceneBeats).toBeUndefined()

    const withV1 = upsertChapterSceneBeats(v2, {
      volume: 1,
      chapter: 3,
      title: "第三章",
      pov: " 林渊 ",
      goal: " 突破 ",
      beats: [makeBeat()],
      updatedAt: "2026-12-11",
    })
    expect(withV1.volumes.map((v) => v.number)).toEqual([1, 2])

    // 已有卷新增更早章（排序）且不传 beats
    const addedEarlier = upsertChapterSceneBeats(withV1, {
      volume: 1,
      chapter: 1,
      title: "第一章",
      beats: [],
      updatedAt: "2026-12-11",
    })
    expect(addedEarlier.volumes[0]?.chapters.map((c) => c.chapter)).toEqual([1, 3])
    expect(addedEarlier.volumes[0]?.chapters[0]?.sceneBeats).toBeUndefined()

    // 已有卷新增新章且带 beats 与 pov/goal
    const addedMid = upsertChapterSceneBeats(addedEarlier, {
      volume: 1,
      chapter: 2,
      title: "第二章",
      pov: "苏七",
      goal: "潜入",
      beats: [makeBeat({ id: "b-mid" })],
      updatedAt: "2026-12-11",
    })
    expect(addedMid.volumes[0]?.chapters.map((c) => c.chapter)).toEqual([1, 2, 3])

    // 更新已有章：保留其它卷和其它章，带 pov/goal 与清空 beats 时保留既有 prose.scenes
    const updatedCh3 = upsertChapterSceneBeats(addedMid, {
      volume: 1,
      chapter: 3,
      title: "第三章修订",
      pov: "新视角",
      goal: "新目标",
      beats: [],
      updatedAt: "2026-12-12",
    })
    const ch3 = updatedCh3.volumes[0]?.chapters.find((c) => c.chapter === 3)
    expect(ch3?.title).toBe("第三章修订")
    expect(ch3?.pov).toBe("新视角")
    expect(ch3?.prose.goal).toBe("新目标")
    expect(ch3?.prose.scenes).toHaveLength(1)
    expect(ch3?.sceneBeats).toBeUndefined()

    // 更新已有章：省略 pov/goal 且写入新 beats
    const updatedAgain = upsertChapterSceneBeats(updatedCh3, {
      volume: 1,
      chapter: 3,
      title: "第三章再修",
      beats: [makeBeat({ id: "b-new" })],
      updatedAt: "2026-12-13",
    })
    const ch3Again = updatedAgain.volumes[0]?.chapters.find((c) => c.chapter === 3)
    expect(ch3Again?.pov).toBe("新视角")
    expect(ch3Again?.sceneBeats?.[0]?.id).toBe("b-new")
    expect(validateOutlineModel(updatedAgain)).toEqual({ ok: true, issues: [] })
  })
})

describe("scene-beats-model 纯函数全覆盖", () => {
  it("buildBeatChapterSummaries 与 filterBeatChapterSummaries 处理 null 模型、非法章号、重复磁盘章与搜索", () => {
    const disk: DiskChapterMeta[] = [
      { chapter: 0, title: "序言", filePath: "/book/wiki/chapters/00.md" },
      { chapter: 1, title: "磁盘第一章", filePath: "/book/wiki/chapters/ch001.md" },
      { chapter: 1, title: "重复第一章", filePath: "/book/wiki/chapters/ch001-dup.md" },
      { chapter: 3, title: "纯磁盘第三章", filePath: "/book/wiki/chapters/ch003.md" },
    ]
    const fromNull = buildBeatChapterSummaries(null, disk)
    expect(fromNull.map((s) => s.chapter)).toEqual([1, 3])
    expect(fromNull[0]?.hasOutlineRecord).toBe(false)

    const summaries = buildBeatChapterSummaries(makeOutline(), disk)
    expect(summaries.map((s) => s.chapter)).toEqual([1, 2, 3])
    expect(summaries[0]?.diskFilePath).toBe("/book/wiki/chapters/ch001.md")
    expect(summaries[1]?.diskFilePath).toBeUndefined()
    expect(summaries[2]?.hasOutlineRecord).toBe(false)

    expect(filterBeatChapterSummaries(summaries, "   ")).toHaveLength(3)
    expect(filterBeatChapterSummaries(summaries, "ch.2").map((s) => s.chapter)).toEqual([2])
    expect(filterBeatChapterSummaries(summaries, "玉佩").map((s) => s.chapter)).toEqual([1])
    expect(filterBeatChapterSummaries(summaries, "不存在关键词")).toEqual([])
  })

  it("buildFourBeatTemplate、reorder、duplicate、remove、update 与 splitCharacterNames", () => {
    const tpl = buildFourBeatTemplate(4, {
      hookTitle: "开场",
      escalationTitle: "升级",
      turningTitle: "转折",
      cliffhangerTitle: "悬念",
    })
    expect(tpl.map((b) => b.sceneFunction)).toEqual(["hook", "escalation", "turning", "cliffhanger"])
    expect(tpl.map((b) => b.targetWords)).toEqual([600, 900, 900, 600])

    // reorder 越界与同位返回拷贝
    expect(reorderSceneBeats(tpl, -1, 1).map((b) => b.title)).toEqual(["开场", "升级", "转折", "悬念"])
    expect(reorderSceneBeats(tpl, 0, 9).map((b) => b.title)).toEqual(["开场", "升级", "转折", "悬念"])
    expect(reorderSceneBeats(tpl, 1, 1).map((b) => b.title)).toEqual(["开场", "升级", "转折", "悬念"])
    expect(reorderSceneBeats(tpl, 0, 2).map((b) => b.title)).toEqual(["升级", "转折", "开场", "悬念"])

    // duplicate 越界、无 characters 与有 characters
    expect(duplicateSceneBeat(tpl, 99, 4)).toHaveLength(4)
    const beatNoChars: OutlineSceneBeat = { ...makeBeat(), characters: undefined }
    const dupedNoChars = duplicateSceneBeat([beatNoChars], 0, 4)
    expect(dupedNoChars).toHaveLength(2)
    expect(dupedNoChars[1]?.characters).toBeUndefined()

    const dupedWithChars = duplicateSceneBeat([makeBeat()], 0, 4)
    expect(dupedWithChars).toHaveLength(2)
    expect(dupedWithChars[1]?.id).not.toBe(dupedWithChars[0]?.id)
    expect(dupedWithChars[1]?.characters).toEqual(["林渊", "守门弟子"])

    expect(removeSceneBeat(tpl, 1).map((b) => b.title)).toEqual(["开场", "转折", "悬念"])
    const patched = updateSceneBeatAt(tpl, 2, { title: "大反转" })
    expect(patched[2]?.title).toBe("大反转")
    expect(patched[0]?.title).toBe("开场")

    expect(splitCharacterNames("林渊, 苏七，赵虎、林渊；师父\n师兄")).toEqual([
      "林渊",
      "苏七",
      "赵虎",
      "师父",
      "师兄",
    ])
  })

  it("mergeImportedOutlinePreservingBeats 覆盖 null 基线、卷号修正、空缺补全与保留既有字段", () => {
    const imported: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-12",
      volumes: [
        {
          number: 1,
          title: "第一卷导入",
          arc: "",
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "导入第一章",
              pov: "导入视角",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "导入目标1", scenes: ["场景A"], emotion: "" },
              updatedAt: "2026-12-12",
            },
            {
              id: "v01c002",
              volume: 1,
              chapter: 2,
              title: "导入第二章",
              pov: "导入视角2",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "补全目标2", scenes: ["导入场景2"], emotion: "" },
              updatedAt: "2026-12-12",
            },
            {
              id: "v01c003",
              volume: 1,
              chapter: 3,
              title: "新章三",
              pov: "",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "目标三", scenes: [], emotion: "" },
              updatedAt: "2026-12-12",
            },
          ],
        },
        {
          number: 2,
          title: "第二卷",
          arc: "",
          chapters: [
            {
              id: "v99c004",
              volume: 99, // 与所属卷号不一致，应被归一化
              chapter: 4,
              title: "卷号归一化章",
              pov: "",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "", scenes: [], emotion: "" },
              updatedAt: "2026-12-12",
            },
          ],
        },
      ],
    }

    // current 为 null 时直接合并
    const fromNull = mergeImportedOutlinePreservingBeats(null, imported, "2026-12-12")
    expect(fromNull.volumes[1]?.chapters[0]?.id).toBe("v02c004")
    expect(fromNull.volumes[1]?.chapters[0]?.volume).toBe(2)

    // current 已有第 1 章（有 beats）与第 2 章（无 beats、无 goal 但有 scenes，再构造一个完全空的第 5 章）
    const base = makeOutline()
    base.volumes[0]?.chapters.push({
      id: "v01c005",
      volume: 1,
      chapter: 5,
      title: "",
      pov: "",
      arc: "",
      entities: [],
      foreshadow: { plant: [], payoff: [] },
      constraints: [],
      prose: { goal: "", scenes: [], emotion: "" },
      updatedAt: "2026-12-11",
    })
    imported.volumes[0]?.chapters.push({
      id: "v01c005",
      volume: 1,
      chapter: 5,
      title: "补全标题5",
      pov: "补全视角5",
      arc: "",
      entities: [],
      foreshadow: { plant: [], payoff: [] },
      constraints: [],
      prose: { goal: "补全目标5", scenes: ["补全场景5"], emotion: "" },
      updatedAt: "2026-12-12",
    })

    const merged = mergeImportedOutlinePreservingBeats(base, imported, "2026-12-12")
    const ch1 = merged.volumes[0]?.chapters.find((c) => c.chapter === 1)
    const ch2 = merged.volumes[0]?.chapters.find((c) => c.chapter === 2)
    const ch5 = merged.volumes[0]?.chapters.find((c) => c.chapter === 5)
    expect(ch1?.title).toBe("雨夜入宗")
    expect(ch1?.sceneBeats).toHaveLength(1)
    expect(ch2?.title).toBe("藏经阁试剑")
    expect(ch2?.prose.goal).toBe("补全目标2")
    expect(ch2?.prose.scenes).toEqual(["既有简纲"])
    expect(ch5?.title).toBe("补全标题5")
    expect(ch5?.pov).toBe("补全视角5")
    expect(ch5?.prose.scenes).toEqual(["补全场景5"])
  })
})

describe("SceneBeatCard 独立组件交互全覆盖", () => {
  afterEach(() => cleanup())

  it("覆盖展开折叠、功能切换、全部字段编辑、角色聚焦不覆盖与切换 beatId 重置", () => {
    const onChange = vi.fn()
    const onMoveUp = vi.fn()
    const onMoveDown = vi.fn()
    const onDuplicate = vi.fn()
    const onRemove = vi.fn()

    const beat1 = makeBeat({ id: "b1", pov: undefined, characters: undefined, targetWords: undefined })
    const { rerender } = render(
      <SceneBeatCard
        beat={beat1}
        index={1}
        total={3}
        onChange={onChange}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onDuplicate={onDuplicate}
        onRemove={onRemove}
      />,
    )

    expect(screen.getByText("5/5")).toBeTruthy()
    fireEvent.change(screen.getByTestId("beat-function-1"), { target: { value: "turning" } })
    expect(onChange).toHaveBeenCalledWith({ sceneFunction: "turning" })

    fireEvent.change(screen.getByTestId("beat-title-1"), { target: { value: "新标题" } })
    expect(onChange).toHaveBeenCalledWith({ title: "新标题" })

    fireEvent.click(screen.getByTestId("beat-move-up-1"))
    fireEvent.click(screen.getByTestId("beat-move-down-1"))
    fireEvent.click(screen.getByTestId("beat-duplicate-1"))
    fireEvent.click(screen.getByTestId("beat-remove-1"))
    expect(onMoveUp).toHaveBeenCalledTimes(1)
    expect(onMoveDown).toHaveBeenCalledTimes(1)
    expect(onDuplicate).toHaveBeenCalledTimes(1)
    expect(onRemove).toHaveBeenCalledTimes(1)

    // 编辑 POV、目标字数（合法与非法）和 5 个核心字段
    const povInput = screen.getByPlaceholderText("visualStudio.sceneBeats.placeholderPov")
    fireEvent.change(povInput, { target: { value: "苏七" } })
    expect(onChange).toHaveBeenCalledWith({ pov: "苏七" })

    const wordsInput = screen.getByPlaceholderText("800")
    fireEvent.change(wordsInput, { target: { value: "1200" } })
    expect(onChange).toHaveBeenCalledWith({ targetWords: 1200 })
    fireEvent.change(wordsInput, { target: { value: "0" } })
    expect(onChange).toHaveBeenCalledWith({ targetWords: undefined })
    fireEvent.change(wordsInput, { target: { value: "" } })
    expect(onChange).toHaveBeenCalledWith({ targetWords: undefined })

    fireEvent.change(screen.getByTestId("beat-entryState-1"), { target: { value: "e" } })
    fireEvent.change(screen.getByTestId("beat-goal-1"), { target: { value: "g" } })
    fireEvent.change(screen.getByTestId("beat-keyChoice-1"), { target: { value: "k" } })
    fireEvent.change(screen.getByTestId("beat-consequence-1"), { target: { value: "c" } })
    fireEvent.change(screen.getByTestId("beat-exitState-1"), { target: { value: "x" } })

    // 角色输入框：聚焦中保持原样；外部更新同 beatId 不覆盖；切换 beatId 时强制重置
    const charsInput = screen.getByTestId("beat-characters-1") as HTMLInputElement
    fireEvent.focus(charsInput)
    fireEvent.change(charsInput, { target: { value: "林渊, " } })
    rerender(
      <SceneBeatCard
        beat={{ ...beat1, characters: ["林渊"] }}
        index={1}
        total={3}
        onChange={onChange}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onDuplicate={onDuplicate}
        onRemove={onRemove}
      />,
    )
    expect(charsInput.value).toBe("林渊, ")

    // 失焦后格式化
    fireEvent.blur(charsInput)
    expect(charsInput.value).toBe("林渊")

    // 非聚焦状态外部变更同步到 draft
    rerender(
      <SceneBeatCard
        beat={{ ...beat1, characters: ["林渊", "赵虎"] }}
        index={1}
        total={3}
        onChange={onChange}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onDuplicate={onDuplicate}
        onRemove={onRemove}
      />,
    )
    expect(charsInput.value).toBe("林渊, 赵虎")

    // 聚焦状态下切换 beat.id -> 重置 draft 与聚焦标志
    fireEvent.focus(charsInput)
    fireEvent.change(charsInput, { target: { value: "临时输入," } })
    rerender(
      <SceneBeatCard
        beat={makeBeat({ id: "b2", entryState: "", goal: "", keyChoice: "", consequence: "", exitState: "", characters: ["师父"] })}
        index={0}
        total={1}
        onChange={onChange}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onDuplicate={onDuplicate}
        onRemove={onRemove}
      />,
    )
    expect(charsInput.value).toBe("师父")
    expect(screen.getByText("0/5")).toBeTruthy()
    expect((screen.getByTestId("beat-move-up-0") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("beat-move-down-0") as HTMLButtonElement).disabled).toBe(true)

    // 折叠与再展开
    const toggleBtn = screen.getByLabelText("visualStudio.sceneBeats.toggleExpand")
    fireEvent.click(toggleBtn)
    expect(screen.queryByTestId("beat-entryState-0")).toBeNull()
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId("beat-entryState-0")).toBeTruthy()
  })
})

describe("SceneBeatsView 工作台全路径与默认加载器覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { id: "p1", name: "测试长篇", path: "/book" }
    mocks.dataVersion = 1
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.findChapterFileByNumber.mockResolvedValue("/book/wiki/chapters/ch001.md")
  })

  afterEach(() => {
    cleanup()
  })

  it("无项目显示空态；空大纲与空磁盘时展示创建首章空态并支持新建首章", async () => {
    mocks.project = null
    const { rerender } = render(<SceneBeatsView />)
    expect(screen.getByTestId("scene-beats-no-project")).toBeTruthy()

    mocks.project = { id: "p1", name: "测试长篇", path: "/book" }
    const emptyLoader = vi.fn().mockResolvedValue({ model: emptyOutlineModel("2026-12-11"), migratedFrom: null })
    rerender(
      <SceneBeatsView
        outlineLoader={emptyLoader}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
      />,
    )

    await waitFor(() => expect(screen.getByText("visualStudio.sceneBeats.noChapterSelectedTitle")).toBeTruthy())
    expect(screen.getByText("visualStudio.sceneBeats.emptyChaptersHint")).toBeTruthy()

    fireEvent.click(screen.getByText("visualStudio.sceneBeats.createFirstChapter"))
    expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy()
    expect(screen.getByText("visualStudio.sceneBeats.emptyBeatsTitle")).toBeTruthy()
  })

  it("覆盖默认磁盘章扫描、默认大纲 Markdown 探测（含 wiki/outlines 与回退候选路径）", async () => {
    // 1. wiki/chapters 含草稿、非法名、正常章；wiki/outlines 含总大纲优先、多普通文件排序、备份与草稿过滤、空文件与读错文件
    mocks.listDirectory.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith("/wiki/chapters")) {
        return [
          { name: "ch002-draft.md", path: "/book/wiki/chapters/ch002-draft.md", is_dir: false },
          { name: "readme.md", path: "/book/wiki/chapters/readme.md", is_dir: false },
          { name: "第2章 暗潮.md", path: "/book/wiki/chapters/第2章 暗潮.md", is_dir: false },
          { name: "第1章 入门.md", path: "/book/wiki/chapters/第1章 入门.md", is_dir: false },
        ]
      }
      if (dirPath.endsWith("/wiki/outlines")) {
        return [
          { name: "outline.bak.md", path: "/book/wiki/outlines/outline.bak.md", is_dir: false },
          { name: "vol2.md", path: "/book/wiki/outlines/vol2.md", is_dir: false },
          { name: "vol1.md", path: "/book/wiki/outlines/vol1.md", is_dir: false },
          { name: "总大纲.md", path: "/book/wiki/outlines/总大纲.md", is_dir: false },
          { name: "broken.md", path: "/book/wiki/outlines/broken.md", is_dir: false },
        ]
      }
      throw new Error("not found")
    })
    mocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("总大纲.md")) return "# 第一卷\n## 第1章 入门\n**本章目标**：入宗"
      if (filePath.endsWith("vol1.md")) return "## 第3章 试剑\n**本章目标**：夺魁"
      if (filePath.endsWith("vol2.md")) return "   "
      if (filePath.endsWith("broken.md")) throw new Error("EACCES")
      throw new Error("ENOENT")
    })

    render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: emptyOutlineModel("2026-12-11"), migratedFrom: null })}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    expect(screen.getByTestId("scene-beats-chapter-2")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByRole("status").textContent).toContain("importCandidateReady")
  })

  it("覆盖默认加载器失败回退：chapters 目录报错、wiki/outlines 失败后命中回退候选文件与全失败返回 null", async () => {
    mocks.listDirectory.mockRejectedValue(new Error("dir missing"))
    mocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("/wiki/outline/outline.md")) throw new Error("missing")
      if (filePath.endsWith("/wiki/outline.md")) return "   "
      if (filePath.endsWith("/sources/outline.md")) return "# 第一卷\n## 第4章 远行\n"
      throw new Error("missing")
    })

    const { rerender } = render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: makeOutline(), migratedFrom: null })}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByTestId("scene-beats-chapter-4")).toBeTruthy()

    // 所有候选均失败 -> importNoOutlineFound
    mocks.readFile.mockRejectedValue(new Error("all missing"))
    mocks.project = { id: "p2", name: "空书", path: "/book2" }
    rerender(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: makeOutline(), migratedFrom: null })}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByRole("status").textContent).toContain("importNoOutlineFound")
  })

  it("覆盖新增章表单校验/取消/已存在提示、脏草稿切章暂存、编辑章头字段、搜索、排序复制删除、诊断条与跳转写作", async () => {
    const outlineSaver = vi.fn().mockResolvedValue(undefined)
    render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: makeOutline(), migratedFrom: null })}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={vi.fn().mockResolvedValue("纯文本无章节标题")}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    // 健康诊断条
    expect(screen.getByTestId("scene-beats-diagnostics").textContent).toContain("100")

    // 搜索章节过滤
    fireEvent.change(screen.getByTestId("scene-beats-search"), { target: { value: "藏经阁" } })
    expect(screen.queryByTestId("scene-beats-chapter-1")).toBeNull()
    expect(screen.getByTestId("scene-beats-chapter-2")).toBeTruthy()
    fireEvent.change(screen.getByTestId("scene-beats-search"), { target: { value: "" } })

    // 点当前已选第 1 章 no-op
    fireEvent.click(screen.getByTestId("scene-beats-chapter-1"))

    // 编辑章节标题/POV/目标并复制、移动、删除 beat
    fireEvent.change(screen.getByTestId("scene-beats-chapter-title-input"), { target: { value: "雨夜入宗·改" } })
    fireEvent.change(screen.getByTestId("scene-beats-chapter-pov"), { target: { value: "林渊POV" } })
    fireEvent.change(screen.getByTestId("scene-beats-chapter-goal"), { target: { value: "新本章目标" } })

    fireEvent.click(screen.getByTestId("beat-duplicate-0"))
    expect(screen.getByTestId("scene-beat-card-1")).toBeTruthy()
    fireEvent.click(screen.getByTestId("beat-move-up-1"))
    fireEvent.click(screen.getByTestId("beat-move-down-0"))
    fireEvent.click(screen.getByTestId("beat-remove-1"))
    expect(screen.queryByTestId("scene-beat-card-1")).toBeNull()

    // 制造衔接断层 + 缺项 + 缺留钩，覆盖 BeatDiagnosticsBar 全部诊断标签
    fireEvent.change(screen.getByTestId("beat-exitState-0"), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("scene-beats-add-beat"))
    const diagText = screen.getByTestId("scene-beats-diagnostics").textContent ?? ""
    expect(diagText).toContain("diagMissingFields")
    expect(diagText).toContain("diagWeakTransition")
    expect(diagText).toContain("diagMissingCliffhanger")

    // 带脏草稿切换到第 2 章 -> 自动内存暂存并置 modelDirty=true
    fireEvent.click(screen.getByTestId("scene-beats-chapter-2"))
    expect(screen.getByTestId("scene-beats-diagnostics").textContent).toContain("diagEmpty")

    // 打开新增章节表单：先测试取消，再测试非法章号拦截、非法卷号兜底、已存在章节跳转提示、新建章节
    fireEvent.click(screen.getByTestId("scene-beats-add-chapter-btn"))
    expect(screen.getByTestId("scene-beats-add-chapter-form")).toBeTruthy()
    fireEvent.click(screen.getByText("common.cancel"))
    expect(screen.queryByTestId("scene-beats-add-chapter-form")).toBeNull()

    fireEvent.click(screen.getByTestId("scene-beats-add-chapter-btn"))
    fireEvent.change(screen.getByTestId("new-chapter-number"), { target: { value: "0" } })
    fireEvent.click(screen.getByTestId("new-chapter-confirm"))
    // 非法章号不会关闭表单
    expect(screen.getByTestId("scene-beats-add-chapter-form")).toBeTruthy()

    // 输入已存在的第 1 章（先令第 2 章变脏以覆盖已存在分支中的 chapterDirty 暂存）
    fireEvent.change(screen.getByTestId("scene-beats-chapter-goal"), { target: { value: "第2章暂存" } })
    fireEvent.change(screen.getByTestId("new-chapter-number"), { target: { value: "1" } })
    fireEvent.change(screen.getByTestId("new-chapter-volume"), { target: { value: "0" } })
    fireEvent.click(screen.getByTestId("new-chapter-confirm"))
    expect(screen.getByRole("status").textContent).toContain("chapterAlreadyExistsSelected")

    // 新建第 6 章（自定义标题触发 title onChange），再新建第 7 章（空标题走默认 Ch.7），再尝试添加已存在章节（非脏态）
    fireEvent.click(screen.getByTestId("scene-beats-add-chapter-btn"))
    fireEvent.change(screen.getByTestId("new-chapter-volume"), { target: { value: "2" } })
    fireEvent.change(screen.getByTestId("new-chapter-number"), { target: { value: "6" } })
    fireEvent.change(screen.getByTestId("new-chapter-title"), { target: { value: "第六章 远征" } })
    fireEvent.click(screen.getByTestId("new-chapter-confirm"))
    expect(screen.getByTestId("scene-beats-chapter-6")).toBeTruthy()

    // 仅 modelDirty=true、chapterDirty=false 时直接点击保存（命中 handleSave 的 ws.model 直存分支）
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-save"))
    })
    expect(outlineSaver).toHaveBeenCalledTimes(1)

    // 非脏态添加已存在章节第 2 章
    fireEvent.click(screen.getByTestId("scene-beats-add-chapter-btn"))
    fireEvent.change(screen.getByTestId("new-chapter-number"), { target: { value: "2" } })
    fireEvent.click(screen.getByTestId("new-chapter-confirm"))
    expect(screen.getByRole("status").textContent).toContain("chapterAlreadyExistsSelected")

    // 新建第 7 章（默认空标题走 Ch.7）
    fireEvent.click(screen.getByTestId("scene-beats-add-chapter-btn"))
    fireEvent.change(screen.getByTestId("new-chapter-volume"), { target: { value: "2" } })
    fireEvent.change(screen.getByTestId("new-chapter-number"), { target: { value: "7" } })
    fireEvent.click(screen.getByTestId("new-chapter-confirm"))
    expect(screen.getByTestId("scene-beats-chapter-7")).toBeTruthy()

    // 导入无章节 Markdown -> importNoChaptersParsed
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByRole("status").textContent).toContain("importNoChaptersParsed")

    // 跳转写作：成功、未找到文件、抛错三种分支
    mocks.findChapterFileByNumber.mockResolvedValueOnce("/book/wiki/chapters/ch006.md")
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-jump-write"))
    })
    expect(mocks.setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch006.md")
    expect(mocks.setActiveView).toHaveBeenCalledWith("wiki")

    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-jump-write"))
    })
    expect(screen.getByRole("status").textContent).toContain("chapterFileNotFound")

    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("scan failed"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-jump-write"))
    })
    expect(screen.getByRole("status").textContent).toContain("chapterFileNotFound")

    // 套用模板并保存（含本次合计 2 次）
    fireEvent.click(screen.getByTestId("scene-beats-apply-template"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-save"))
    })
    expect(outlineSaver).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("status").textContent).toContain("savedNotice")
  })

  it("覆盖加载抛错、保存失败、导入抛错与同项目脏草稿下 dataVersion 刷新不被覆盖", async () => {
    const outlineLoader = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom-load"))
      .mockResolvedValue({ model: makeOutline(), migratedFrom: null })
    const outlineSaver = vi.fn().mockRejectedValueOnce(new Error("disk-readonly"))
    const outlineMarkdownLoader = vi.fn().mockRejectedValueOnce(new Error("import-boom"))

    const { rerender } = render(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={outlineMarkdownLoader}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("scene-beats-load-error")).toBeTruthy())
    expect(screen.getByTestId("scene-beats-load-error").textContent).toContain("boom-load")

    // 点击重试恢复
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-retry-load"))
    })
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())

    // 导入抛错展示 saveError
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByTestId("scene-beats-save-error").textContent).toContain("import-boom")

    // 改脏草稿后触发 dataVersion 刷新 -> 保留未保存草稿
    fireEvent.change(screen.getByTestId("scene-beats-chapter-title-input"), { target: { value: "未保存本地标题" } })
    mocks.dataVersion = 2
    rerender(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={outlineSaver}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={outlineMarkdownLoader}
      />,
    )
    await waitFor(() => expect(outlineLoader).toHaveBeenCalledTimes(3))
    expect((screen.getByTestId("scene-beats-chapter-title-input") as HTMLInputElement).value).toBe("未保存本地标题")

    // 保存失败展示 saveError
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-save"))
    })
    expect(screen.getByTestId("scene-beats-save-error").textContent).toContain("disk-readonly")
  })

  it("覆盖 res.error 损坏响应、加载态、同项目无脏态刷新回退、空模型导入与卸载中异步守卫", async () => {
    let resolvePendingLoad!: (v: { model: OutlineModel | null; migratedFrom: null; error?: string }) => void
    const pendingLoad = new Promise<{ model: OutlineModel | null; migratedFrom: null; error?: string }>((r) => {
      resolvePendingLoad = r
    })

    const outlineLoader = vi
      .fn()
      .mockReturnValueOnce(pendingLoad)
      .mockResolvedValueOnce({ model: makeOutline(), migratedFrom: null })
      .mockResolvedValueOnce({
        model: {
          ...makeOutline(),
          volumes: [{ number: 1, title: "第一卷", arc: "", chapters: [makeOutline().volumes[0]!.chapters[0]!] }],
        },
        migratedFrom: null,
      })
      .mockResolvedValueOnce({ model: emptyOutlineModel("2026-12-11"), migratedFrom: null })

    const { rerender, unmount } = render(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={vi.fn().mockResolvedValue("# 第一卷\n## 第1章 导入章\n")}
      />,
    )

    // 首次加载中展示 loading 文案
    expect(screen.getByRole("status").textContent).toContain("common.loading")

    // 返回 res.error（非 reject）-> 展示 loadError 并锁写
    await act(async () => {
      resolvePendingLoad({ model: null, migratedFrom: null, error: "corrupt-outline-json" })
    })
    await waitFor(() => expect(screen.getByTestId("scene-beats-load-error")).toBeTruthy())
    expect(screen.getByTestId("scene-beats-load-error").textContent).toContain("corrupt-outline-json")

    // 重试恢复并切到第 2 章
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-retry-load"))
    })
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-2")).toBeTruthy())
    fireEvent.click(screen.getByTestId("scene-beats-chapter-2"))

    // 非脏态 dataVersion 刷新且第 2 章已消失 -> 自动回退到第 1 章
    mocks.dataVersion = 2
    rerender(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={vi.fn().mockResolvedValue("# 第一卷\n## 第1章 导入章\n")}
      />,
    )
    await waitFor(() => expect(screen.queryByTestId("scene-beats-chapter-2")).toBeNull())
    expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy()

    // 刷新为空模型 -> selectedChapter 留空但可在空模型上直接导入大纲 Markdown
    mocks.project = { id: "p-empty", name: "空项目", path: "/book-empty" }
    rerender(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={vi.fn().mockResolvedValue(undefined)}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={vi.fn().mockResolvedValue("# 第一卷\n## 第1章 导入章\n")}
      />,
    )
    await waitFor(() => expect(screen.getByText("visualStudio.sceneBeats.noChapterSelectedTitle")).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy()

    // 卸载期间并发挂起的导入、保存与跳章回调（含 reject）不会在卸载后写状态
    let resolveDeferredImport!: (v: string | null) => void
    let resolveDeferredSave!: () => void
    let resolveDeferredJump!: (v: string | null) => void
    mocks.findChapterFileByNumber.mockReturnValueOnce(
      new Promise<string | null>((r) => {
        resolveDeferredJump = r
      }),
    )
    const deferredImport = vi.fn(
      () =>
        new Promise<string | null>((r) => {
          resolveDeferredImport = r
        }),
    )
    const deferredSave = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveDeferredSave = r
        }),
    )

    rerender(
      <SceneBeatsView
        outlineLoader={outlineLoader}
        outlineSaver={deferredSave}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={deferredImport}
      />,
    )
    fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    fireEvent.click(screen.getByTestId("scene-beats-save"))
    fireEvent.click(screen.getByTestId("scene-beats-jump-write"))
    unmount()
    await act(async () => {
      resolveDeferredImport("# 第一卷\n## 第9章\n")
      resolveDeferredSave()
      resolveDeferredJump("/book-empty/wiki/chapters/ch1.md")
    })
  })

  it("覆盖 model=null（纯磁盘章）下的暂存/新建/保存、wiki/outlines 空文件回退以及卸载期 reject 守卫", async () => {
    // 1. wiki/outlines 存在但仅有空白文件（chunks.length===0），回落到 candidates 读取成功
    mocks.listDirectory.mockImplementation(async (dirPath: string) => {
      if (dirPath.endsWith("/wiki/outlines")) {
        return [{ name: "blank.md", path: "/book/wiki/outlines/blank.md", is_dir: false }]
      }
      return []
    })
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("blank.md")) return "   "
      if (p.endsWith("/wiki/outline/outline.md")) return "# 第一卷\n## 第9章 回退章\n"
      throw new Error("ENOENT")
    })

    const saver = vi.fn().mockResolvedValue(undefined)
    const view1 = render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: null, migratedFrom: null })}
        outlineSaver={saver}
        chapterFilesLoader={vi.fn().mockResolvedValue([
          { chapter: 1, title: "磁盘一", filePath: "/book/wiki/chapters/ch1.md" },
          { chapter: 2, title: "磁盘二", filePath: "/book/wiki/chapters/ch2.md" },
        ])}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())

    // 在 model=null 状态下直接新增第 3 章（命中 stashed=null -> summaries & emptyOutlineModel）
    fireEvent.click(screen.getByTestId("scene-beats-add-chapter-btn"))
    fireEvent.change(screen.getByTestId("new-chapter-number"), { target: { value: "3" } })
    fireEvent.click(screen.getByTestId("new-chapter-confirm"))
    expect(screen.getByTestId("scene-beats-chapter-3")).toBeTruthy()
    view1.unmount()

    // 2. model=null 时直接编辑磁盘第 1 章并切换到第 2 章（命中 stashChapterDraftInMemory 的 baseModel ?? emptyOutlineModel）
    const view2 = render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: null, migratedFrom: null })}
        outlineSaver={saver}
        chapterFilesLoader={vi.fn().mockResolvedValue([
          { chapter: 1, title: "磁盘一", filePath: "/book/wiki/chapters/ch1.md" },
          { chapter: 2, title: "磁盘二", filePath: "/book/wiki/chapters/ch2.md" },
        ])}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    fireEvent.click(screen.getByTestId("scene-beats-add-beat"))
    fireEvent.click(screen.getByTestId("scene-beats-chapter-2"))
    // 导入命中 wiki/outlines 空块回落到 candidates
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    })
    expect(screen.getByTestId("scene-beats-chapter-9")).toBeTruthy()
    view2.unmount()

    // 3. model=null 时直接编辑并保存（命中 handleSave 的 ws.model ?? emptyOutlineModel）
    const view3 = render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: null, migratedFrom: null })}
        outlineSaver={saver}
        chapterFilesLoader={vi.fn().mockResolvedValue([
          { chapter: 1, title: "磁盘一", filePath: "/book/wiki/chapters/ch1.md" },
        ])}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    fireEvent.click(screen.getByTestId("scene-beats-add-beat"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("scene-beats-save"))
    })
    expect(saver).toHaveBeenCalledTimes(1)
    view3.unmount()

    // 4. 卸载期 loader/import/save/jump 全部 reject -> 命中 !isContextActive 的 catch 分支
    let rejLoad!: (e: Error) => void
    const vLoadRej = render(
      <SceneBeatsView
        outlineLoader={() => new Promise((_, r) => { rejLoad = r })}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
      />,
    )
    vLoadRej.unmount()
    await act(async () => { rejLoad(new Error("late-load-rej")) })

    let rejImport!: (e: Error) => void
    let rejSave!: (e: Error) => void
    let rejJump!: (e: Error) => void
    mocks.findChapterFileByNumber.mockReturnValueOnce(new Promise<string | null>((_, r) => { rejJump = r }))
    const vActRej = render(
      <SceneBeatsView
        outlineLoader={vi.fn().mockResolvedValue({ model: makeOutline(), migratedFrom: null })}
        outlineSaver={() => new Promise<void>((_, r) => { rejSave = r })}
        chapterFilesLoader={vi.fn().mockResolvedValue([])}
        outlineMarkdownLoader={() => new Promise<string | null>((_, r) => { rejImport = r })}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("scene-beats-chapter-1")).toBeTruthy())
    fireEvent.click(screen.getByTestId("scene-beats-add-beat"))
    fireEvent.click(screen.getByTestId("scene-beats-import-outline"))
    fireEvent.click(screen.getByTestId("scene-beats-save"))
    fireEvent.click(screen.getByTestId("scene-beats-jump-write"))
    vActRej.unmount()
    await act(async () => {
      rejImport(new Error("late-import-rej"))
      rejSave(new Error("late-save-rej"))
      rejJump(new Error("late-jump-rej"))
    })
  })
})
