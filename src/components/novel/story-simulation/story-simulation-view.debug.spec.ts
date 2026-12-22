import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

describe("story simulation debug process view wiring", () => {
  it("wires debug traces from the simulation engine into the simulating panel", () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        "src/components/novel/story-simulation/story-simulation-view.tsx",
      ),
      "utf8",
    )

    expect(source).toContain("debugTraces")
    expect(source).toContain("setDebugTraces")
    expect(source).toContain("addDebugTrace")
    expect(source).toContain("onDebugTrace")
    expect(source).toContain("debugTraces={debugTraces}")
  })

  it("renders a timeline and process observation switch in the simulating panel", () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        "src/components/novel/story-simulation/simulation-debug-panels.tsx",
      ),
      "utf8",
    ) + readFileSync(
      resolve(
        process.cwd(),
        "src/components/novel/story-simulation/story-simulation-view.tsx",
      ),
      "utf8",
    ) + readFileSync(
      resolve(
        process.cwd(),
        "src/components/novel/story-simulation/simulation-phase-views.tsx",
      ),
      "utf8",
    )

    const zh = JSON.parse(
      readFileSync(resolve(process.cwd(), "src/i18n/zh.json"), "utf8"),
    ) as {
      components: {
        storySim: {
          debugPanels: {
            tabTimeline: string
            blackboardVisibleEvents: string
            agentVisibleEventCount: string
          }
          phaseViews: {
            tabTimeline: string
            tabOverview: string
          }
        }
      }
    }

    expect(source).toContain("components.storySim.debugPanels.tabTimeline")
    expect(source).toContain("components.storySim.phaseViews.tabTimeline")
    expect(source).toContain("components.storySim.phaseViews.tabOverview")
    expect(source).toContain("ProcessDebugPanel")
    expect(source).toContain("components.storySim.debugPanels.blackboardVisibleEvents")
    expect(source).toContain("components.storySim.debugPanels.agentVisibleEventCount")
    expect(zh.components.storySim.debugPanels.tabTimeline).toBe("时间线")
    expect(zh.components.storySim.phaseViews.tabTimeline).toBe("时间线")
    expect(zh.components.storySim.phaseViews.tabOverview).toBe("概览")
    expect(zh.components.storySim.debugPanels.blackboardVisibleEvents).toContain("Blackboard")
    expect(zh.components.storySim.debugPanels.blackboardVisibleEvents).toContain("可见事件")
    expect(zh.components.storySim.debugPanels.agentVisibleEventCount).toContain("可见事件")
  })
})
