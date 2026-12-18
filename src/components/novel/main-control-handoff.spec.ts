import { afterEach, describe, expect, it } from "vitest"
import {
  advanceProjectGeneration,
  runRegisteredProjectResetCallbacks,
} from "@/lib/project-reset-registry"
import {
  clearMainControlGoalHandoff,
  clearMainControlTabHandoff,
  peekMainControlGoalHandoff,
  peekMainControlTabHandoff,
  setMainControlGoalHandoff,
  setMainControlTabHandoff,
} from "./main-control-handoff"

describe("main-control-handoff 按 projectPath 隔离", () => {
  afterEach(() => {
    clearMainControlGoalHandoff()
    clearMainControlTabHandoff()
    clearMainControlGoalHandoff("/proj/a")
    clearMainControlTabHandoff("/proj/a")
    clearMainControlGoalHandoff("/proj/b")
    clearMainControlTabHandoff("/proj/b")
  })

  it("A 项目设置的 goal/tab 不会泄漏到 B 项目，也不回退全局键", () => {
    setMainControlGoalHandoff("全局目标")
    setMainControlTabHandoff("drafts")
    setMainControlGoalHandoff("为「第一章」生成本章草稿", "C:\\proj\\a")
    setMainControlTabHandoff("live", "C:\\proj\\a")

    expect(peekMainControlGoalHandoff("C:/proj/a")).toBe("为「第一章」生成本章草稿")
    expect(peekMainControlTabHandoff("C:/proj/a")).toBe("live")
    expect(peekMainControlGoalHandoff("/proj/b")).toBeNull()
    expect(peekMainControlTabHandoff("/proj/b")).toBeNull()
    expect(peekMainControlGoalHandoff()).toBe("全局目标")
    expect(peekMainControlTabHandoff()).toBe("drafts")

    clearMainControlGoalHandoff("C:/proj/a")
    clearMainControlTabHandoff("C:/proj/a")
    expect(peekMainControlGoalHandoff("C:/proj/a")).toBeNull()
    expect(peekMainControlTabHandoff("C:/proj/a")).toBeNull()
    expect(peekMainControlGoalHandoff()).toBe("全局目标")
  })

  it("C-04: 项目代际递增或触发全局 project-reset-registry 回调时自动失效旧项目交接", () => {
    setMainControlGoalHandoff("A 项目旧目标", "/proj/a")
    setMainControlTabHandoff("drafts", "/proj/a")
    expect(peekMainControlGoalHandoff("/proj/a")).toBe("A 项目旧目标")

    advanceProjectGeneration()
    expect(peekMainControlGoalHandoff("/proj/a")).toBeNull()
    expect(peekMainControlTabHandoff("/proj/a")).toBeNull()

    setMainControlGoalHandoff("新代际目标", "/proj/b")
    setMainControlTabHandoff("live", "/proj/b")
    runRegisteredProjectResetCallbacks()
    expect(peekMainControlGoalHandoff("/proj/b")).toBeNull()
    expect(peekMainControlTabHandoff("/proj/b")).toBeNull()
  })
})
