// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { ProofreadPanel, type ProofreadReplacePayload } from "./proofread-panel"

describe("ProofreadPanel (#198.1)", () => {
  afterEach(() => {
    cleanup()
  })

  it("只读扫描绝不自动改正文，展示 [待补] 阻断汇总并支持跳表定位与显式单条替换", async () => {
    const text = [
      "林悬慢慢的说：“这事真让人气的不行。”",
      "此处插入大比细节 [待补：补三招剑法] 后转场 [TK]。",
      "他又拿出手机看了十分钟。",
    ].join("\n")

    const onJumpToRange = vi.fn()
    const onReplaceRange = vi.fn<(payload: ProofreadReplacePayload) => void>()

    render(
      <ProofreadPanel
        text={text}
        chapterTitle="第08章 山门试剑"
        defaultEraPack="gufeng"
        canonNames={["林玄", "青云宗"]}
        onJumpToRange={onJumpToRange}
        onReplaceRange={onReplaceRange}
      />,
    )

    // 1. 面板打开与动态加载 pinyin-pro 完成后，绝不自动改写正文
    await waitFor(() => {
      expect(screen.getByTestId("proofread-pinyin-status").textContent).toContain("已接入 2 条正典名录同音校对")
    })
    expect(onReplaceRange).not.toHaveBeenCalled()

    // 严禁存在静默/一键批量替换按钮
    expect(screen.queryByRole("button", { name: /全部替换|一键替换|自动修复/ })).toBeNull()

    // 2. 展示 [待补] 导出阻断汇总条，点击「查看跳表」切换至跳表并触发定位回调
    const blocker = screen.getByTestId("proofread-placeholder-blocker")
    expect(blocker.textContent).toContain("2 处未完稿占位符")

    fireEvent.click(screen.getByTestId("proofread-jump-placeholders-tab"))
    const placeholderItems = screen.getAllByTestId("proofread-placeholder-item")
    expect(placeholderItems).toHaveLength(2)
    expect(placeholderItems[0]!.textContent).toContain("[待补：补三招剑法]")

    fireEvent.click(within(placeholderItems[0]!).getByTestId("proofread-placeholder-jump"))
    const expectedStart = text.indexOf("[待补：补三招剑法]")
    expect(onJumpToRange).toHaveBeenCalledWith(
      expectedStart,
      expectedStart + "[待补：补三招剑法]".length,
    )
    expect(onReplaceRange).not.toHaveBeenCalled()

    // 3. 切回正典同音页签，确认动态 import("pinyin-pro") 检出 “林悬 -> 林玄”
    fireEvent.click(screen.getByTestId("proofread-tab-homophone_canon"))
    const homophoneItems = await screen.findAllByTestId("proofread-issue-item")
    expect(homophoneItems).toHaveLength(1)
    expect(homophoneItems[0]!.textContent).toContain("林悬")
    expect(homophoneItems[0]!.textContent).toContain("林玄")

    // 4. 仅当用户显式点击该条「替换此项」时，才触发一次精确选区替换回调
    fireEvent.click(within(homophoneItems[0]!).getByTestId("proofread-apply-single"))
    expect(onReplaceRange).toHaveBeenCalledTimes(1)
    const callArg = onReplaceRange.mock.calls[0]![0]
    expect(callArg.originalText).toBe("林悬")
    expect(callArg.replacement).toBe("林玄")
    expect(text.slice(callArg.start, callArg.end)).toBe("林悬")
  })

  it("切换时代违和词包实时更新建议且始终保持只读，不自动替换；open=false 时不渲染", () => {
    const text = "他端着咖啡刷手机。"
    const onReplaceRange = vi.fn()

    const { rerender } = render(
      <ProofreadPanel
        text={text}
        defaultEraPack="none"
        onReplaceRange={onReplaceRange}
      />,
    )

    expect(screen.getByTestId("proofread-tab-era_forbidden").textContent).toContain("0")
    expect(screen.queryByTestId("proofread-placeholder-blocker")).toBeNull()

    // 切换至古风词包：检出“咖啡”和“手机”
    fireEvent.change(screen.getByTestId("proofread-era-select"), {
      target: { value: "gufeng" },
    })
    expect(screen.getByTestId("proofread-tab-era_forbidden").textContent).toContain("2")

    // 切换至民国词包：放行“咖啡”，仅拦截“手机”
    fireEvent.change(screen.getByTestId("proofread-era-select"), {
      target: { value: "minguo" },
    })
    expect(screen.getByTestId("proofread-tab-era_forbidden").textContent).toContain("1")
    expect(onReplaceRange).not.toHaveBeenCalled()

    // 不可盲替的词条（手机）不渲染「替换此项」按钮
    fireEvent.click(screen.getByTestId("proofread-tab-era_forbidden"))
    const eraItems = screen.getAllByTestId("proofread-issue-item")
    expect(eraItems).toHaveLength(1)
    expect(within(eraItems[0]!).queryByTestId("proofread-apply-single")).toBeNull()

    // open=false 时不渲染面板
    rerender(<ProofreadPanel open={false} text={text} onReplaceRange={onReplaceRange} />)
    expect(screen.queryByTestId("proofread-panel")).toBeNull()
  })

  it("支持点击「定位」按钮跳转并支持关闭按钮回调", () => {
    const text = "他慢慢的说了一句。"
    const onJumpToRange = vi.fn()
    const onClose = vi.fn()

    render(
      <ProofreadPanel
        text={text}
        onJumpToRange={onJumpToRange}
        onClose={onClose}
      />,
    )

    const issueItem = screen.getByTestId("proofread-issue-item")
    fireEvent.click(within(issueItem).getByTestId("proofread-locate-btn"))
    const idx = text.indexOf("的")
    expect(onJumpToRange).toHaveBeenCalledWith(idx, idx + 1)

    fireEvent.click(screen.getByTestId("proofread-close-btn"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
