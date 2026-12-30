// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TimelineFile } from "@/lib/novel/memory"
import { StoryClockStrip } from "./story-clock-strip"

afterEach(cleanup)

const SAMPLE_TIMELINE: TimelineFile = {
  version: 1,
  serial: 2,
  updatedAt: "2026-12-20",
  calendar: {
    calendarName: "大宣纪年",
    epochLabel: "天元历",
    chapterUnitLabel: "章",
    anchors: [
      { chapterNumber: 1, calendarDate: "天元三年春三月", era: "天元三年" },
      { chapterNumber: 12, calendarDate: "天元三年大雪初五", era: "天元三年" },
    ],
  },
  entries: [
    { chapterNumber: 14, event: "宗门考核期限", calendarLabel: "天元三年腊月十五", importance: "major" },
  ],
}

describe("StoryClockStrip — 只读故事时钟条与双时间轴主线保护徽章 (#174)", () => {
  it("渲染回忆闪回（flashback）主线头态保护徽章、季节气候提示与临期约定倒计时", () => {
    render(
      <StoryClockStrip
        currentChapter={12}
        chapterFrontmatter={{ timelineMode: "flashback", storyDayOffset: -365 }}
        timelineFile={SAMPLE_TIMELINE}
        currentStoryYear={1020}
        characterAges={[{ characterName: "林砚", birthStoryYear: 1002 }]}
        deadlines={[{ id: "pact-snow", title: "寒山之约", targetChapter: 13 }]}
        defaultExpanded
      />,
    )

    expect(screen.getByTestId("story-clock-date").textContent).toContain("天元三年大雪初五")
    expect(screen.getByTestId("story-clock-season").textContent).toContain("冬季")
    expect(screen.getByTestId("story-clock-day-offset").textContent).toBe("-365天")
    expect(screen.getByTestId("story-clock-mode-badge").textContent).toContain("回忆闪回")
    expect(screen.getByTestId("story-clock-head-guard-badge").textContent).toContain("不覆写主线头态")
    expect(screen.getByTestId("story-clock-protection-notice").textContent).toContain("阻断覆写主线角色")
    expect(screen.getByTestId("story-clock-climate").textContent).toContain("冬季")
    expect(screen.getByTestId("story-clock-countdown-pact-snow").textContent).toContain("寒山之约")
    expect(screen.getByTestId("story-clock-countdown-pact-snow").textContent).toContain("还剩 1 章")
    expect(screen.getByTestId("story-clock-ages").textContent).toContain("林砚 18岁")
  })

  it("无历法配置与缺省 timelineMode 时优雅降级为 mainline，并支持折叠/展开切换", () => {
    render(<StoryClockStrip currentChapter={5} timelineFile={null} />)

    expect(screen.getByTestId("story-clock-date").textContent).toBe("第 5 章")
    expect(screen.getByTestId("story-clock-mode-badge").textContent).toContain("主线时间轴")
    expect(screen.queryByTestId("story-clock-head-guard-badge")).toBeNull()
    expect(screen.queryByTestId("story-clock-details")).toBeNull()

    fireEvent.click(screen.getByTestId("story-clock-toggle"))
    expect(screen.getByTestId("story-clock-toggle").getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByTestId("story-clock-legacy-fallback").textContent).toContain("尚未在 .novel/timeline.json")
    expect(screen.getByTestId("story-clock-countdowns-empty")).toBeTruthy()
  })

  it("传入 projectPath 时按需只读加载 timeline，加载失败时展示非阻断降级提示", async () => {
    const okLoader = vi.fn(async () => SAMPLE_TIMELINE)
    render(
      <StoryClockStrip
        projectPath="C:/mock-novel"
        currentChapter={12}
        timelineMode="sidestory"
        timelineLoader={okLoader}
        defaultExpanded
      />,
    )

    await waitFor(() => expect(screen.getByTestId("story-clock-date").textContent).toContain("大雪初五"))
    expect(okLoader).toHaveBeenCalledWith("C:/mock-novel")
    expect(screen.getByTestId("story-clock-mode-badge").textContent).toContain("番外支线")
    expect(screen.getByTestId("story-clock-head-guard-badge")).toBeTruthy()

    cleanup()
    const failingLoader = vi.fn(async () => {
      throw new Error("timeline-corrupt")
    })
    render(
      <StoryClockStrip
        projectPath="C:/mock-novel"
        currentChapter={3}
        timelineLoader={failingLoader}
        defaultExpanded
      />,
    )
    await waitFor(() => expect(screen.getByTestId("story-clock-error").textContent).toContain("timeline-corrupt"))
    expect(screen.getByTestId("story-clock-date").textContent).toBe("第 3 章")
  })
})
