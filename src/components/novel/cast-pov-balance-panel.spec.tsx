// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { CastPovBalancePanel } from "./cast-pov-balance-panel"
import type { CastBalanceChapterInput } from "@/lib/novel/review"

afterEach(cleanup)

function buildSampleChapters(): CastBalanceChapterInput[] {
  return Array.from({ length: 12 }, (_, idx) => {
    const num = idx + 1
    if (num === 1) return { chapterNumber: num, text: "沈砚辞与顾清欢在长街会面，老陆在巷口警戒。" }
    if (num <= 7) return { chapterNumber: num, text: "沈砚辞查验密账，沈大人命人封锁城门。苏青负责外围接应。" }
    if (num === 11) {
      return { chapterNumber: num, text: "【沈砚辞视角】\n沈砚辞步入大堂。\n【苏青视角】\n苏青在后院拦截信使。" }
    }
    return { chapterNumber: num, text: "苏青率领巡防队排查暗桩，苏青连夜审讯证人。" }
  })
}

describe("CastPovBalancePanel — 群像戏份均衡、冷宫告警与同场景 POV 跳切面板", () => {
  it("支持 5/10/20 章滑窗切换并实时更新主角出场率、SVG 条形图与 P2 非阻断徽章", () => {
    render(
      <CastPovBalancePanel
        chapters={buildSampleChapters()}
        protagonists={["沈砚辞"]}
        supportingCast={["苏青", "顾清欢", "老陆"]}
        entityAliases={{ 沈砚辞: ["沈大人"] }}
      />,
    )
    expect(screen.getByTestId("cast-balance-p2-badge").textContent).toContain("P2")
    expect(screen.getByTestId("cast-balance-bar-svg")).toBeTruthy()
    expect(screen.getByTestId("cast-summary-protagonist-appearance").textContent).toContain("60%")

    fireEvent.click(screen.getByTestId("cast-balance-window-5"))
    expect(screen.getByTestId("cast-balance-window-5").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("cast-summary-protagonist-appearance").textContent).toContain("20%")
    expect(screen.getByTestId("cast-balance-alerts").textContent).toContain("主角")

    fireEvent.click(screen.getByTestId("cast-balance-window-20"))
    expect(screen.getByTestId("cast-balance-window-20").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("cast-summary-protagonist-appearance").textContent).toContain("67%")
  })

  it("渲染核心配角冷宫列表与同场景 POV 跳切提示，并支持动态调整冷宫阈值", () => {
    render(
      <CastPovBalancePanel
        chapters={buildSampleChapters()}
        protagonists={["沈砚辞"]}
        supportingCast={["苏青", "顾清欢", "老陆"]}
        entityAliases={{ 沈砚辞: ["沈大人"] }}
      />,
    )
    expect(screen.getByTestId("cast-cold-bench-item-顾清欢")).toBeTruthy()
    expect(screen.getByTestId("cast-cold-bench-item-老陆")).toBeTruthy()
    expect(screen.queryByTestId("cast-cold-bench-item-苏青")).toBeNull()

    const povItems = screen.getAllByTestId("cast-pov-switch-item")
    expect(povItems).toHaveLength(1)
    expect(povItems[0]?.textContent).toContain("沈砚辞 → 苏青")

    fireEvent.change(screen.getByTestId("cast-cold-bench-threshold"), { target: { value: "10" } })
    expect(screen.getByTestId("cast-cold-bench-item-顾清欢")).toBeTruthy()
  })

  it("无章节数据时呈现空态且不渲染条形图", () => {
    render(<CastPovBalancePanel chapters={[]} />)
    expect(screen.getByTestId("cast-balance-empty")).toBeTruthy()
    expect(screen.queryByTestId("cast-balance-bar-svg")).toBeNull()
  })

  it("注入 projectPath 时按需调用章节与别称加载器并在加载失败时展示错误态", async () => {
    const chapterLoader = vi.fn(async () => ({
      chapters: [
        { chapterNumber: 1, text: "沈大人与清欢巡夜。" },
        { chapterNumber: 2, text: "沈砚辞独自回府。" },
      ],
      discoveredProtagonists: ["沈砚辞"],
    }))
    const aliasLoader = vi.fn(async () => ({ 沈砚辞: ["沈大人"], 顾清欢: ["清欢"] }))

    render(<CastPovBalancePanel projectPath="C:/mock-novel" chapterLoader={chapterLoader} aliasLoader={aliasLoader} />)
    await waitFor(() => expect(screen.getByTestId("cast-balance-member-沈砚辞")).toBeTruthy())
    expect(chapterLoader).toHaveBeenCalledWith("C:/mock-novel")
    expect(aliasLoader).toHaveBeenCalledWith("C:/mock-novel")
    expect(screen.getByTestId("cast-balance-member-沈砚辞").textContent).toContain("提及 2 次")

    cleanup()
    const failingLoader = vi.fn(async () => { throw new Error("disk-read-denied") })
    render(<CastPovBalancePanel projectPath="C:/mock-novel" chapterLoader={failingLoader} aliasLoader={aliasLoader} />)
    await waitFor(() => expect(screen.getByTestId("cast-balance-error").textContent).toContain("disk-read-denied"))
  })
})
