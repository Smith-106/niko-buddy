import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StyleExemplar } from "./style-exemplars-loader"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  readFile: (...args: unknown[]) => fsMocks.readFile(...args),
}))

import {
  checkChapterStyleDrift,
  loadAndSelectDualModeExemplars,
  mountDualModeExemplarsToContext,
  selectDualModeExemplarAnchors,
} from "./style-drift-guard"

function ex(overrides: Partial<StyleExemplar>): StyleExemplar {
  return {
    exemplarId: overrides.exemplarId ?? "ex-1",
    chapterId: overrides.chapterId ?? "chapter-001",
    text: overrides.text ?? "示例段落。",
    markType: overrides.markType ?? "style",
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    ...(overrides.note ? { note: overrides.note } : {}),
  }
}

beforeEach(() => {
  fsMocks.readFile.mockReset()
})

describe("style-drift-guard（MOD-03 双态样本与机械漂移校验）", () => {
  it("空样本数组优雅降级为空结构", () => {
    const res = selectDualModeExemplarAnchors([])
    expect(res).toEqual({
      exemplars: [],
      colloquialAnchor: null,
      narrativeAnchor: null,
      anchorBlockText: "",
    })
  })

  it("单条样本保持长度 1 且生成锚点块", () => {
    const res = selectDualModeExemplarAnchors([
      ex({ exemplarId: "single", text: "风吹过长巷，他把茶盏搁回石桌边缘，沉默半晌没有抬头。" }),
    ])
    expect(res.exemplars).toHaveLength(1)
    expect(res.anchorBlockText).toContain("## 双态文风对照样本")
  })

  it("自动精选口语短节拍 + 叙述长句双态对照样本并挂载至上下文包", () => {
    const colloquial = ex({
      exemplarId: "ex-col",
      markType: "voice",
      text: "“行了吧！”他笑了一声。“咱真要进那院子？”“咋不进？走呗。”",
    })
    const narrative = ex({
      exemplarId: "ex-nar",
      markType: "style",
      text: "暮色像一层微凉的细纱缓缓笼罩住整座青石镇，远山轮廓在残照的余晖中渐次沉入灰蓝色的雾霭里，连檐角悬着的旧铜铃也垂首不动。",
    })
    const extra = ex({
      exemplarId: "ex-extra",
      markType: "thrill",
      text: "长剑出鞘，寒光一闪。",
    })

    const selection = selectDualModeExemplarAnchors([narrative, colloquial, extra])
    expect(selection.colloquialAnchor?.exemplarId).toBe("ex-col")
    expect(selection.narrativeAnchor?.exemplarId).toBe("ex-nar")
    expect(selection.colloquialAnchor?.note).toContain("[双态锚点·口语短节拍]")
    expect(selection.narrativeAnchor?.note).toContain("[双态锚点·叙述长句]")
    expect(selection.exemplars).toHaveLength(3)
    expect(selection.anchorBlockText).toContain("[口语短节拍]")
    expect(selection.anchorBlockText).toContain("[叙述长句]")

    const pack = { styleExemplars: undefined as StyleExemplar[] | undefined, writingStyle: "冷峻克制" }
    mountDualModeExemplarsToContext(pack, [narrative, colloquial])
    expect(pack.styleExemplars).toHaveLength(2)
    expect(pack.writingStyle).toContain("冷峻克制")
    expect(pack.writingStyle).toContain("## 双态文风对照样本")

    // 幂等重复挂载不重复追加区块
    const before = pack.writingStyle
    mountDualModeExemplarsToContext(pack, [narrative, colloquial])
    expect(pack.writingStyle).toBe(before)
  })

  it("loadAndSelectDualModeExemplars 读取失败优雅降级为空", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
    const res = await loadAndSelectDualModeExemplars("/proj")
    expect(res.exemplars).toEqual([])
    expect(res.anchorBlockText).toBe("")
  })

  it("checkChapterStyleDrift：稳定正文零告警，剧烈句长/对白/口语漂移触发阈值告警", () => {
    const baseline = [
      "“这事算了吧，咱先回去。”他摆摆手，“别再盯着那扇门看了，没啥好看的！”",
      "“行啊，那走呗。”她顺手把伞收好，“可明早还得来呢。”",
      "夜风把巷口的灯笼吹得直晃，两人踩着积水往回赶。",
    ].join("\n")

    const stable = checkChapterStyleDrift(baseline, baseline)
    expect(stable.drifted).toBe(false)
    expect(stable.alerts).toHaveLength(0)

    const driftedCandidate = [
      "于是整座城市在漫长而静谧的夜色中逐渐陷入了一种近乎凝固的庄严秩序里，所有的灯火都以极其规律的节奏在潮湿的石板路上投下修长而冰冷的倒影。",
      "观测者独自立于高塔之巅，冷静地审视着远方不断延展的港口轮廓线与错落有致的仓房建筑群，内心却没有任何波澜起伏。",
    ].join("\n")

    const report = checkChapterStyleDrift(baseline, driftedCandidate)
    expect(report.drifted).toBe(true)
    expect(report.fingerprintDriftScore).toBeGreaterThan(0.3)
    expect(report.alerts.map((a) => a.metric)).toEqual(
      expect.arrayContaining(["fingerprint", "avgSentenceLen", "dialogueRatio", "colloquialPerK"]),
    )

    const emptyCheck = checkChapterStyleDrift("", driftedCandidate)
    expect(emptyCheck.drifted).toBe(false)
  })
})
