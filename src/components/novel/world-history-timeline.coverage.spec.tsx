// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import type { WorldBlueprint } from "@/lib/novel/canon"
import { WorldHistoryTimeline, parseWorldTimelineEvents } from "./world-history-timeline"

function makeBlueprint(history?: string[], conflicts?: string[]): WorldBlueprint {
  return {
    layers: {
      history,
      conflicts,
    },
  } as unknown as WorldBlueprint
}

describe("WorldHistoryTimeline coverage", () => {
  it("parses all era formats, fallbacks, and empty layers", () => {
    const empty = parseWorldTimelineEvents(makeBlueprint(undefined, undefined))
    expect(empty).toEqual([])

    const events = parseWorldTimelineEvents(
      makeBlueprint(
        [
          "   ",
          "【上古纪元】灵脉初生。随后群雄并起争锋天下。",
          "[中世纪] 这是一段超过三十二个字符且没有任何句号或感叹号或问号的超长历史描述文本用于测试切片分支",
          "近古：群星陨落！天地大变。",
          "纯叙述没有纪元前缀的历史事件",
        ],
        [
          "【正魔大战】延续百年的宗门倾轧。",
          "无前缀冲突事件",
        ],
      ),
    )
    expect(events).toHaveLength(6)
    expect(events[0]?.era).toBe("上古纪元")
    expect(events[1]?.era).toBe("中世纪")
    expect(events[2]?.era).toBe("近古")
    expect(events[3]?.era).toBe("#4")
    expect(events[5]?.era).toBe("C2")
  })

  it("renders empty state and populated history + conflict cards", () => {
    const { rerender } = render(<WorldHistoryTimeline blueprint={makeBlueprint([], [])} />)
    expect(screen.getByTestId("world-history-timeline-empty")).toBeTruthy()

    rerender(
      <WorldHistoryTimeline
        blueprint={makeBlueprint(["【第一纪】大裂变。"], ["【边境战火】南北对峙。"])}
      />,
    )
    expect(screen.getByTestId("world-history-timeline")).toBeTruthy()
    expect(screen.getByTestId("world-timeline-card-history-0")).toBeTruthy()
    expect(screen.getByTestId("world-timeline-card-conflict-0")).toBeTruthy()
  })
})
