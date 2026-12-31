// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { ReaderPatiencePanel } from "./reader-patience-panel"
import type { ReaderPatienceChapterInput } from "@/lib/novel/review"

afterEach(cleanup)

function buildDemoChapters(): ReaderPatienceChapterInput[] {
  return [
    {
      chapterNumber: 1,
      title: "初入宗门受辱",
      tone: "suppress",
      hasSubstantiveDelta: false,
      text: "大殿之上众人嗤笑，他遭人羞辱被迫跪下赔罪，屈辱隐忍无力反抗，最终重伤吐血退场。",
    },
    {
      chapterNumber: 2,
      title: "再遭逼迫",
      tone: "suppress",
      hasSubstantiveDelta: false,
      text: "长老冷哼嘲讽，当众退婚并夺走资源，他咬牙隐忍却绝望落败，在嘲弄中窝囊离去。",
    },
    {
      chapterNumber: 3,
      title: "设定百科与连续压抑",
      tone: "suppress",
      hasSubstantiveDelta: false,
      text: [
        "所谓灵脉体系本质上起源于上古时期的灵气划分，按照帝国法则通常分为九大阶层，换言之这是等级森严的核心机制。",
        "简而言之，根据圣院机制与古籍记载，修行原理分为以下三个阶段，一方面取决于灵根纯度，另一方面取决于法阵结构，综上所述制度极为严密。",
        "众所周知，北境联盟制度同样历史悠久，指的是四大世家执掌的议事体系，也就是说任何法令都须三层审核，由此可见其结构极为稳固。",
      ].join("\n"),
    },
    {
      chapterNumber: 4,
      title: "绝地反杀",
      tone: "climax",
      hasActionFight: true,
      hasSubstantiveDelta: true,
      thrillScore: 0.9,
      text: "「今日清算旧账！」他拔剑暴起，一剑斩断法器，当众突破晋级反杀强敌，全场哗然震惊，彻底逆转破局。",
    },
  ]
}

describe("ReaderPatiencePanel — 读者耐心余额曲线与弃书毒点轻面板 (#133.2)", () => {
  it("渲染纯 SVG 耐心折线图、P2 诊断徽章与毒点切片列表，并支持品类敏感度预设切换", () => {
    render(<ReaderPatiencePanel chapters={buildDemoChapters()} />)

    expect(screen.getByTestId("reader-patience-p2-badge").textContent).toContain("P2")
    expect(screen.getByTestId("reader-patience-curve-svg")).toBeTruthy()
    expect(screen.getByTestId("reader-patience-polyline")).toBeTruthy()
    expect(screen.getByTestId("reader-patience-danger-line")).toBeTruthy()
    expect(screen.getByTestId("reader-patience-critical-line")).toBeTruthy()
    expect(screen.getByTestId("reader-patience-poison-list")).toBeTruthy()

    const balancedEnd = screen.getByTestId("reader-patience-summary-end").textContent ?? ""

    // 切换至快节奏爽文预设：期末耐心余额更低且 tab 选中状态更新
    fireEvent.click(screen.getByTestId("reader-patience-preset-fast_paced_shuangwen"))
    expect(
      screen.getByTestId("reader-patience-preset-fast_paced_shuangwen").getAttribute("aria-selected"),
    ).toBe("true")
    const fastEnd = screen.getByTestId("reader-patience-summary-end").textContent ?? ""
    expect(fastEnd).not.toBe(balancedEnd)

    // 切换至慢热群像预设
    fireEvent.click(screen.getByTestId("reader-patience-preset-literary_slowburn"))
    expect(
      screen.getByTestId("reader-patience-preset-literary_slowburn").getAttribute("aria-selected"),
    ).toBe("true")
  })

  it("支持点击曲线章节节点查看单章收支明细并按毒点类型过滤", () => {
    const onSelectChapter = vi.fn()
    render(<ReaderPatiencePanel chapters={buildDemoChapters()} onSelectChapter={onSelectChapter} />)

    // 点击第 3 章节点
    fireEvent.click(screen.getByTestId("patience-point-ch-3"))
    expect(onSelectChapter).toHaveBeenCalledWith(3)
    expect(screen.getByTestId("reader-patience-chapter-detail")).toBeTruthy()
    expect(screen.getByTestId("reader-patience-chapter-detail").textContent).toContain("3")

    // 按说明文毒点类型过滤
    fireEvent.click(screen.getByTestId("reader-patience-filter-exposition_wall"))
    expect(screen.getByTestId("reader-patience-poison-item-ch3-exposition_wall")).toBeTruthy()

    // 清除单章筛选
    fireEvent.click(screen.getByTestId("reader-patience-clear-chapter"))
    expect(screen.queryByTestId("reader-patience-chapter-detail")).toBeNull()
  })

  it("无章节数据时展示空态且不渲染 SVG 曲线", () => {
    render(<ReaderPatiencePanel chapters={[]} />)
    expect(screen.getByTestId("reader-patience-empty")).toBeTruthy()
    expect(screen.queryByTestId("reader-patience-curve-svg")).toBeNull()
  })

  it("传入 projectPath 时调用只读 chapterLoader 并在异常时优雅展示错误态", async () => {
    const loader = vi.fn(async () => ({ chapters: buildDemoChapters() }))
    render(<ReaderPatiencePanel projectPath="C:/mock-novel" chapterLoader={loader} />)

    await waitFor(() => expect(screen.getByTestId("reader-patience-curve-svg")).toBeTruthy())
    expect(loader).toHaveBeenCalledWith("C:/mock-novel")

    cleanup()
    const failingLoader = vi.fn(async () => {
      throw new Error("chapter-load-failed")
    })
    render(<ReaderPatiencePanel projectPath="C:/mock-novel" chapterLoader={failingLoader} />)
    await waitFor(() =>
      expect(screen.getByTestId("reader-patience-error").textContent).toContain("chapter-load-failed"),
    )
  })

  it("ignores stale async chapterLoader responses and resets selectedChapter/kindFilter when projectPath changes", async () => {
    let resolveBookA: ((val: { chapters: ReaderPatienceChapterInput[] }) => void) | undefined
    const bookAChapters = buildDemoChapters()
    const bookBChapters: ReaderPatienceChapterInput[] = [
      {
        chapterNumber: 1,
        title: "新书开篇",
        text: "“走！”他一剑破敌，当场反杀。",
      },
    ]

    const loader = vi.fn((path: string) => {
      if (path === "C:/book-a") {
        return new Promise<{ chapters: ReaderPatienceChapterInput[] }>((resolve) => {
          resolveBookA = resolve
        })
      }
      return Promise.resolve({ chapters: bookBChapters })
    })

    const { rerender } = render(
      <ReaderPatiencePanel projectPath="C:/book-a" chapterLoader={loader} />,
    )

    // 在 book-a 尚未返回前切到 book-b
    rerender(<ReaderPatiencePanel projectPath="C:/book-b" chapterLoader={loader} />)
    await waitFor(() => expect(screen.getByTestId("patience-point-ch-1")).toBeTruthy())
    expect(screen.queryByTestId("patience-point-ch-3")).toBeNull()

    // 迟到的 book-a 响应不应污染 book-b 状态
    resolveBookA?.({ chapters: bookAChapters })
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByTestId("patience-point-ch-3")).toBeNull()

    // 切回有选中章节的场景后再切书，selectedChapter 与 kindFilter 必须重置
    fireEvent.click(screen.getByTestId("patience-point-ch-1"))
    expect(screen.getByTestId("reader-patience-chapter-detail")).toBeTruthy()
    rerender(<ReaderPatiencePanel projectPath="C:/book-c" chapterLoader={loader} />)
    await waitFor(() => expect(screen.queryByTestId("reader-patience-chapter-detail")).toBeNull())
  })

  it("Issue #209-9: 125 章长篇默认展示全书曲线不硬截断 20 章，并支持切换全书/近50/近20视图窗口", () => {
    const longBookChapters: ReaderPatienceChapterInput[] = Array.from({ length: 125 }, (_, i) => ({
      chapterNumber: i + 1,
      title: `第${i + 1}章`,
      tone: i % 4 === 0 ? "climax" : "neutral",
      hasSubstantiveDelta: true,
      text: i % 4 === 0
        ? "「杀出去！」他拔剑反杀强敌，当场突破晋级，逆转局势。"
        : "「小心埋伏。」两人穿过山谷，探明敌人布防并夺取密信。",
    }))

    render(<ReaderPatiencePanel chapters={longBookChapters} />)

    // 默认选中全书，不丢失前 105 章主体曲线
    expect(screen.getByTestId("reader-patience-window-all").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("reader-patience-range-info").textContent).toContain("125")
    expect(screen.getByTestId("patience-point-ch-1")).toBeTruthy()
    expect(screen.getByTestId("patience-point-ch-60")).toBeTruthy()
    expect(screen.getByTestId("patience-point-ch-125")).toBeTruthy()

    const fullBookEndPatience = screen.getByTestId("reader-patience-summary-end").textContent

    // 切换至近 50 章视图窗口：展示 76..125，且全书汇总数值不失真
    fireEvent.click(screen.getByTestId("reader-patience-window-latest_50"))
    expect(screen.getByTestId("reader-patience-window-latest_50").getAttribute("aria-selected")).toBe("true")
    expect(screen.queryByTestId("patience-point-ch-1")).toBeNull()
    expect(screen.getByTestId("patience-point-ch-76")).toBeTruthy()
    expect(screen.getByTestId("patience-point-ch-125")).toBeTruthy()
    expect(screen.getByTestId("reader-patience-summary-end").textContent).toBe(fullBookEndPatience)

    // 切换至近 20 章视图窗口：展示 106..125
    fireEvent.click(screen.getByTestId("reader-patience-window-latest_20"))
    expect(screen.queryByTestId("patience-point-ch-105")).toBeNull()
    expect(screen.getByTestId("patience-point-ch-106")).toBeTruthy()
    expect(screen.getByTestId("patience-point-ch-125")).toBeTruthy()

    // 切回全书视图恢复第 1 章节点
    fireEvent.click(screen.getByTestId("reader-patience-window-all"))
    expect(screen.getByTestId("patience-point-ch-1")).toBeTruthy()
  })
})
