import { describe, expect, it } from "vitest"
import {
  advanceDirectorPhase,
  createDirectorPipeline,
  DIRECTOR_PHASES,
  directorPipelineSummary,
  directorVolumeArcSummary,
  phaseGateOutput,
  resolveDirectorGatePolicy,
  retryDirectorPhase,
  type PhaseGateInput,
} from "./director-pipeline"
import { getBuiltinPipelineRecipe } from "../control-plane/pipeline-recipe"

function passingInput(): PhaseGateInput {
  return {
    idea: { title: "长夜灯", genre: "悬疑", coreConflict: "灯下藏凶" },
    worldComplete: true,
    protagonistNamed: true,
    antagonistNamed: true,
    frameworkChosen: true,
    volumesPlanned: true,
    firstChapterReady: true,
  }
}

describe("director-pipeline（吸收自 ANWA services/novel/director 阶段门模式）", () => {
  it("阶段序列固定 5 段；初始 idea=running 其余 pending", () => {
    expect(DIRECTOR_PHASES).toEqual(["idea", "world", "character", "outline", "chapters"])
    const s = createDirectorPipeline()
    expect(s.currentPhase).toBe("idea")
    expect(s.statuses.idea).toBe("running")
    expect(s.statuses.chapters).toBe("pending")
  })

  it("phaseGateOutput 逐阶段出口条件精确校验", () => {
    expect(phaseGateOutput("idea", { ...passingInput(), idea: { title: "", genre: "悬疑", coreConflict: "x" } })).toContain("书名")
    expect(phaseGateOutput("world", { ...passingInput(), worldComplete: false })).toContain("世界骨架")
    expect(phaseGateOutput("character", { ...passingInput(), antagonistNamed: false })).toContain("对手")
    expect(phaseGateOutput("outline", { ...passingInput(), frameworkChosen: false })).toContain("情节框架")
    expect(phaseGateOutput("chapters", { ...passingInput(), firstChapterReady: false })).toContain("首章")
    expect(phaseGateOutput("chapters", passingInput())).toBeNull()
  })

  it("全过门：逐阶段推进至 completed；状态单向 done", () => {
    let state = createDirectorPipeline()
    for (let i = 0; i < DIRECTOR_PHASES.length; i++) {
      const result = advanceDirectorPhase(state, passingInput())
      expect(result.advanced).toBe(true)
      state = result.state
    }
    expect(state.statuses.idea).toBe("done")
    expect(state.statuses.chapters).toBe("done")
  })

  it("末阶段过门 → completed=true", () => {
    let state = createDirectorPipeline()
    for (let i = 0; i < DIRECTOR_PHASES.length - 1; i++) state = advanceDirectorPhase(state, passingInput()).state
    const last = advanceDirectorPhase(state, passingInput())
    expect(last.completed).toBe(true)
  })

  it("未过门 → failed + 重试计数；retryDirectorPhase 回 running 后可再推进", () => {
    let state = createDirectorPipeline()
    const blocked = advanceDirectorPhase(state, { ...passingInput(), idea: { title: "", genre: "悬疑", coreConflict: "x" } })
    expect(blocked.advanced).toBe(false)
    expect(blocked.blockedReason).toContain("书名")
    state = blocked.state
    expect(state.statuses.idea).toBe("failed")
    expect(state.retryCount.idea).toBe(1)

    state = retryDirectorPhase(state)
    expect(state.statuses.idea).toBe("running")

    const retry = advanceDirectorPhase(state, { ...passingInput(), idea: { title: "", genre: "", coreConflict: "x" } })
    expect(retry.state.retryCount.idea).toBe(2)
  })

  it("重试通过后 currentPhase 前移", () => {
    let state = advanceDirectorPhase(
      createDirectorPipeline(),
      { ...passingInput(), idea: { title: "", genre: "", coreConflict: "" } },
    ).state
    expect(state.currentPhase).toBe("idea")
    expect(state.statuses.idea).toBe("failed")
    state = retryDirectorPhase(state)
    const ok = advanceDirectorPhase(state, passingInput())
    expect(ok.advanced).toBe(true)
    expect(ok.state.currentPhase).toBe("world")
    expect(ok.state.statuses.idea).toBe("done")
  })

  it("directorPipelineSummary 渲染全阶段与重试标记", () => {
    const state = advanceDirectorPhase(
      createDirectorPipeline(),
      { ...passingInput(), idea: { title: "", genre: "", coreConflict: "" } },
    ).state
    const summary = directorPipelineSummary(state)
    expect(summary).toContain("导演管线 @ idea")
    expect(summary).toContain("✗ idea")
    expect(summary).toContain("（重试 1）")
  })

  it("确定性：同输入双跑全等", () => {
    const a = advanceDirectorPhase(createDirectorPipeline(), passingInput())
    const b = advanceDirectorPhase(createDirectorPipeline(), passingInput())
    expect(a.advanced).toBe(b.advanced)
    expect(a.state.currentPhase).toBe(b.state.currentPhase)
    expect(JSON.stringify(a.state.statuses)).toBe(JSON.stringify(b.state.statuses))
  })
})

describe("director-pipeline（增补：中间字段缺口的出口文案与早退语义）", () => {
  it("idea 段 genre / coreConflict 缺失时给出各自专属原因（不只是书名）", () => {
    expect(phaseGateOutput("idea", { ...passingInput(), idea: { title: "长夜灯", genre: "  ", coreConflict: "灯下藏凶" } })).toBe("题材缺失")
    expect(phaseGateOutput("idea", { ...passingInput(), idea: { title: "长夜灯", genre: "悬疑", coreConflict: "" } })).toBe("核心冲突缺失")
    // 三项齐备 → 放行
    expect(phaseGateOutput("idea", passingInput())).toBeNull()
  })

  it("character 段主角先于对手校验：仅对手缺失时才报对手未建立", () => {
    const noProtagonist = phaseGateOutput("character", { ...passingInput(), protagonistNamed: false, antagonistNamed: false })
    expect(noProtagonist).toBe("主角未建立")
    expect(phaseGateOutput("character", { ...passingInput(), protagonistNamed: true, antagonistNamed: false })).toBe("对手未建立")
    expect(phaseGateOutput("character", passingInput())).toBeNull()
  })

  it("outline 段框架先于分卷校验：框架已选但分卷未规划 → 分卷未规划", () => {
    expect(phaseGateOutput("outline", { ...passingInput(), frameworkChosen: true, volumesPlanned: false })).toBe("分卷未规划")
    expect(phaseGateOutput("outline", { ...passingInput(), frameworkChosen: false, volumesPlanned: false })).toBe("情节框架未选型")
    expect(phaseGateOutput("outline", passingInput())).toBeNull()
  })

  it("非 failed 阶段重试是空操作：原样返回同一状态（不误改 running/done）", () => {
    const running = createDirectorPipeline()
    expect(running.statuses.idea).toBe("running")
    expect(retryDirectorPhase(running)).toBe(running)
    expect(retryDirectorPhase(running).statuses.idea).toBe("running")

    const done = advanceDirectorPhase(running, passingInput()).state
    expect(done.statuses.idea).toBe("done")
    expect(retryDirectorPhase(done)).toBe(done)
    expect(retryDirectorPhase(done).statuses.idea).toBe("done")
    expect(retryDirectorPhase(done).currentPhase).toBe(done.currentPhase)
  })

  it("directorVolumeArcSummary 渲染卷弧滚动状态：未开始 / 各段标签与完成计数", () => {
    expect(
      directorVolumeArcSummary({ volumeNumber: 2, segment: null, completedInVolume: 0 }, 12),
    ).toBe("卷弧滚动：第2卷 [未开始] 0/12 章")
    expect(
      directorVolumeArcSummary({ volumeNumber: 1, segment: "转", completedInVolume: 7 }, 10),
    ).toBe("卷弧滚动：第1卷 [转] 7/10 章")
  })

  it("R2-W02：阻塞失败落 lastError，成功推进与末阶段完成均清空 lastError", () => {
    const init = createDirectorPipeline()
    const failedIdea = advanceDirectorPhase(init, { ...passingInput(), idea: { title: "", genre: "悬疑", coreConflict: "x" } })
    expect(failedIdea.advanced).toBe(false)
    expect(failedIdea.state.lastError).toBe("书名缺失")

    const retried = retryDirectorPhase(failedIdea.state)
    const passedIdea = advanceDirectorPhase(retried, passingInput())
    expect(passedIdea.advanced).toBe(true)
    expect(passedIdea.state.lastError).toBeUndefined()

    // 推进到 chapters 阶段并先失败一次，再通过完成
    let st = passedIdea.state
    st = advanceDirectorPhase(st, passingInput()).state // world -> character
    st = advanceDirectorPhase(st, passingInput()).state // character -> outline
    st = advanceDirectorPhase(st, passingInput()).state // outline -> chapters
    const failedChapters = advanceDirectorPhase(st, { ...passingInput(), firstChapterReady: false })
    expect(failedChapters.state.lastError).toBe("首章未就绪")
    const completed = advanceDirectorPhase(retryDirectorPhase(failedChapters.state), passingInput())
    expect(completed.completed).toBe(true)
    expect(completed.state.lastError).toBeUndefined()
  })

  it("#169 Slot 3: allows discovery authors and no-antagonist / no-volumes genres to initialize without blocking", () => {
    const sliceOfLifeInput: PhaseGateInput = {
      idea: { title: "山居茶事", genre: "种田日常", coreConflict: "" },
      worldComplete: false,
      protagonistNamed: true,
      antagonistNamed: false,
      frameworkChosen: false,
      volumesPlanned: false,
      firstChapterReady: true,
    }

    // 传统默认策略下仍严格拦截
    expect(phaseGateOutput("idea", sliceOfLifeInput)).toBe("核心冲突缺失")
    expect(phaseGateOutput("character", sliceOfLifeInput)).toBe("对手未建立")
    expect(phaseGateOutput("outline", sliceOfLifeInput)).toBe("情节框架未选型")

    // 使用 discovery + requireAntagonistOnInit=false + requireVolumesOnInit=false 零阻断开书
    const sliceRecipe = getBuiltinPipelineRecipe("slice-of-life-romance")!
    expect(resolveDirectorGatePolicy(sliceRecipe)).toEqual({
      authorStyle: "discovery",
      requireAntagonistOnInit: false,
      requireVolumesOnInit: false,
    })

    let state = createDirectorPipeline()
    for (let i = 0; i < DIRECTOR_PHASES.length; i += 1) {
      const res = advanceDirectorPhase(state, sliceOfLifeInput, sliceRecipe)
      expect(res.advanced).toBe(true)
      expect(res.blockedReason).toBeUndefined()
      state = res.state
      if (i === DIRECTOR_PHASES.length - 1) {
        expect(res.completed).toBe(true)
      }
    }
    expect(state.statuses.idea).toBe("done")
    expect(state.statuses.world).toBe("done")
    expect(state.statuses.character).toBe("done")
    expect(state.statuses.outline).toBe("done")
    expect(state.statuses.chapters).toBe("done")

    // 仅关闭反派门控（如硬科幻探索题材），仍校验核心冲突、世界骨架、框架与分卷
    const scifiRecipe = getBuiltinPipelineRecipe("hard-scifi-worldbuilding")!
    expect(phaseGateOutput("character", { ...passingInput(), antagonistNamed: false }, scifiRecipe)).toBeNull()
    expect(phaseGateOutput("outline", { ...passingInput(), volumesPlanned: false }, scifiRecipe)).toBe("分卷未规划")
  })
})
