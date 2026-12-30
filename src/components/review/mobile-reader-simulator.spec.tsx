// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MobileReaderSimulator } from "./mobile-reader-simulator"

afterEach(cleanup)

function buildDemoChapter(): string {
  // P1: 短对话（normal）
  const p1 = "「这封密信，你确定今晚要拆？」"
  // P2: 180 字中等密集段（番茄 19 字/行=10 行 warn；起点 17 字/行=11 行 brick；护眼 21 字/行=9 行 warn）
  const p2 =
    "雨点敲打着青瓦屋檐，院中积水倒映出走廊下摇曳的灯火。他没有立刻回答，而是把信封翻来覆去看了三遍，确认火漆印上那道细不可察的裂痕并非潮气所致。城北暗桩已经断了七日音讯，如今骤然送来一纸加急密笺，字里行间未必全是求援。他缓缓将信纸摊在案几上，指腹轻轻摩挲过边缘潮湿的纸纤维，忽然听见墙外传来极轻的瓦片碎裂声。夜风骤冷，灯芯微微一晃，整间书房顿时陷入半明半暗的寂静之中。"
  // P3: 240+ 字黑砖墙段（三档下均为 11+ 行 brick，且整章超过 340 字触发首屏红线）
  const p3 =
    "走廊尽头的铜铃并未作响，可院门外的脚步声却一步步逼近台阶，沉稳而克制，像是刻意踩在雨声最密的那一瞬。他抬手吹熄了案头油灯，顺势将密信折入袖中，脚步轻得几乎听不见半点摩擦声，贴着书架阴影退至窗棂侧畔。透过半寸窗缝望出去，三道披着玄色蓑衣的身影正停在石阶下，领头那人左腕缠着褪色的赤绳，正是三年前在沧州渡口失踪的旧部。他心头骤然一紧，手指悄然搭上腰间短刃，暗自盘算着若对方真是受命灭口，自己从后院翻墙脱身需要几息工夫。雨幕越发稠密，屋檐水帘连成白线，院中无人先开口，空气沉得几乎压断呼吸。"
  return [p1, p2, p3].join("\n\n")
}

describe("MobileReaderSimulator — 6 寸竖屏读者沉浸模拟器 (#168.F6)", () => {
  it("渲染 6 寸竖屏视口、只读与 P2 徽章、首屏红线与黑砖段落告警标注", () => {
    render(
      <MobileReaderSimulator
        content={buildDemoChapter()}
        chapterNumber={12}
        chapterTitle="第十二章 雨夜密笺"
      />,
    )

    expect(screen.getByTestId("mobile-reader-simulator")).toBeTruthy()
    expect(screen.getByTestId("mobile-simulator-readonly-badge")).toBeTruthy()
    expect(screen.getByTestId("mobile-simulator-p2-badge")).toBeTruthy()
    expect(screen.getByTestId("mobile-simulator-phone-frame").getAttribute("data-preset")).toBe("fanqie")
    expect(screen.getByTestId("mobile-simulator-phone-frame").getAttribute("data-theme")).toBe("day")

    // 首屏 ~340 字红线已渲染
    expect(screen.getByTestId("mobile-simulator-first-screen-line")).toBeTruthy()

    // 段落热力标注：P1 normal, P2 warn (10L @ 19/line), P3 brick (13L @ 19/line)
    expect(screen.getByTestId("mobile-simulator-para-1").getAttribute("data-heat-level")).toBe("normal")
    expect(screen.getByTestId("mobile-simulator-para-2").getAttribute("data-heat-level")).toBe("warn")
    expect(screen.getByTestId("mobile-simulator-para-3").getAttribute("data-heat-level")).toBe("brick")

    // 只读断段建议清单与免静默改写声明可见
    expect(screen.getByTestId("mobile-simulator-readonly-notice")).toBeTruthy()
    expect(screen.getByTestId("mobile-simulator-suggestions-list")).toBeTruthy()
  })

  it("切换三平台折行预设（番茄 19 / 起点 17 / 护眼 21）实时重算折行数与黑砖热力分级", () => {
    render(<MobileReaderSimulator content={buildDemoChapter()} />)

    const p2Before = Number(screen.getByTestId("mobile-simulator-para-2").getAttribute("data-estimated-lines"))
    expect(screen.getByTestId("mobile-simulator-para-2").getAttribute("data-heat-level")).toBe("warn")

    // 切换至起点（17 字/行）：P2 折行增加并升级为 brick 黑砖墙
    fireEvent.click(screen.getByTestId("mobile-simulator-preset-qidian"))
    expect(screen.getByTestId("mobile-simulator-preset-qidian").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("mobile-simulator-phone-frame").getAttribute("data-preset")).toBe("qidian")
    const p2Qidian = Number(screen.getByTestId("mobile-simulator-para-2").getAttribute("data-estimated-lines"))
    expect(p2Qidian).toBeGreaterThan(p2Before)
    expect(screen.getByTestId("mobile-simulator-para-2").getAttribute("data-heat-level")).toBe("brick")

    // 切换至护眼（21 字/行）：P2 折行减少
    fireEvent.click(screen.getByTestId("mobile-simulator-preset-comfort"))
    expect(screen.getByTestId("mobile-simulator-preset-comfort").getAttribute("aria-selected")).toBe("true")
    const p2Comfort = Number(screen.getByTestId("mobile-simulator-para-2").getAttribute("data-estimated-lines"))
    expect(p2Comfort).toBeLessThan(p2Before)
  })

  it("支持日间 / 夜间 / 护眼纸张配色切换", () => {
    render(<MobileReaderSimulator content={buildDemoChapter()} />)

    fireEvent.click(screen.getByTestId("mobile-simulator-theme-night"))
    expect(screen.getByTestId("mobile-simulator-theme-night").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("mobile-simulator-phone-frame").getAttribute("data-theme")).toBe("night")

    fireEvent.click(screen.getByTestId("mobile-simulator-theme-sepia"))
    expect(screen.getByTestId("mobile-simulator-theme-sepia").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("mobile-simulator-phone-frame").getAttribute("data-theme")).toBe("sepia")
  })

  it("支持点击黑砖段落聚焦该段断段建议并清除筛选，以及触发 onClose 回调", () => {
    const onClose = vi.fn()
    render(<MobileReaderSimulator content={buildDemoChapter()} onClose={onClose} />)

    fireEvent.click(screen.getByTestId("mobile-simulator-para-3"))
    expect(screen.getByTestId("mobile-simulator-clear-selection")).toBeTruthy()

    fireEvent.click(screen.getByTestId("mobile-simulator-clear-selection"))
    expect(screen.queryByTestId("mobile-simulator-clear-selection")).toBeNull()

    fireEvent.click(screen.getByTestId("mobile-simulator-close"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("空正文展示空态，短于 340 字的正文展示首屏内提示且不渲染黑砖告警", () => {
    const { rerender } = render(<MobileReaderSimulator content="   " />)
    expect(screen.getByTestId("mobile-simulator-empty")).toBeTruthy()
    expect(screen.queryByTestId("mobile-simulator-phone-frame")).toBeNull()

    rerender(<MobileReaderSimulator content={"「明天见。」\n他转身离开了院子。"} />)
    expect(screen.getByTestId("mobile-simulator-first-screen-short")).toBeTruthy()
    expect(screen.queryByTestId("mobile-simulator-first-screen-line")).toBeNull()
    expect(screen.getByTestId("mobile-simulator-suggestions-empty")).toBeTruthy()
  })
})
