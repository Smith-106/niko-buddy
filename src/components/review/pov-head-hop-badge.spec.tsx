// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { PovHeadHopBadge } from "./pov-head-hop-badge"

afterEach(cleanup)

function buildSampleChapter(): string {
  return [
    "林青推开书房木门，雨声顺着檐角灌入。",
    "苏婉面上维持着微笑，心下却暗自庆幸刚才没把密信拿出来。",
    "---",
    "苏婉回到厢房，暗忖今晚必须把后路安排妥当。",
    "陈默隔窗望来，心头一凛，意识到事态已然失控。",
  ].join("\n")
}

describe("PovHeadHopBadge — 场景级 POV 防头跳只读审校徽章区 (#199.4)", () => {
  it("渲染只读徽章、人工复核声明、场景视点与命中行号/摘录/置信度，并支持跳转回调", () => {
    const onJumpToLine = vi.fn()
    render(
      <PovHeadHopBadge
        content={buildSampleChapter()}
        chapterNumber={18}
        chapterTitle="雨夜密谈"
        initialPovCharacter="林青"
        knownCharacters={["林青", "苏婉", "陈默"]}
        onJumpToLine={onJumpToLine}
      />,
    )

    expect(screen.getByTestId("pov-head-hop-badge")).toBeTruthy()
    expect(screen.getByTestId("pov-head-hop-readonly-badge")).toBeTruthy()
    expect(screen.getByTestId("pov-head-hop-priority-badge")).toBeTruthy()
    expect(screen.getByTestId("pov-head-hop-manual-notice")).toBeTruthy()

    // 场景 1 视点=林青（显式指定），场景 2 自动切分并重置为苏婉（首段推断）
    expect(screen.getByTestId("pov-head-hop-scene-1").getAttribute("data-pov-character")).toBe("林青")
    expect(screen.getByTestId("pov-head-hop-scene-2").getAttribute("data-pov-character")).toBe("苏婉")

    // 命中 2 条头跳告警（L2 苏婉、L5 陈默）
    expect(screen.getByTestId("pov-head-hop-findings-list")).toBeTruthy()
    const finding0 = screen.getByTestId("pov-head-hop-finding-0")
    expect(finding0.getAttribute("data-line")).toBe("2")
    expect(finding0.getAttribute("data-severity")).toBe("P1")
    expect(screen.getByTestId("pov-head-hop-excerpt-0").textContent).toContain("暗自庆幸")
    expect(screen.getByTestId("pov-head-hop-confidence-0")).toBeTruthy()

    fireEvent.click(screen.getByTestId("pov-head-hop-jump-0"))
    expect(onJumpToLine).toHaveBeenCalledWith(2)
  })

  it("切换视点人物（输入框与快速胶囊）实时重算告警并支持关闭场景切分重置", () => {
    const singleScene = [
      "林青坐在桌前沉默不语。",
      "苏婉心想今晚无论如何不能露馅。",
    ].join("\n")

    render(
      <PovHeadHopBadge
        content={singleScene}
        initialPovCharacter="林青"
        knownCharacters={["林青", "苏婉"]}
      />,
    )

    // 初始以林青为 POV：苏婉心想命中 1 条
    expect(screen.getByTestId("pov-head-hop-finding-0")).toBeTruthy()

    // 点击快速人物胶囊切换到苏婉：告警清零并展示安全空告警态
    const suWanBtn = screen
      .getByTestId("pov-head-hop-quick-characters")
      .querySelector('button[data-character="苏婉"]')
    expect(suWanBtn).toBeTruthy()
    fireEvent.click(suWanBtn!)
    expect(screen.getByTestId("pov-head-hop-clean")).toBeTruthy()
    expect(screen.queryByTestId("pov-head-hop-findings-list")).toBeNull()

    // 手动输入回林青，再次触发告警
    fireEvent.change(screen.getByTestId("pov-head-hop-pov-input"), {
      target: { value: "林青" },
    })
    expect(screen.getByTestId("pov-head-hop-finding-0")).toBeTruthy()

    // 一键扫描按钮递增扫描版本计数
    fireEvent.click(screen.getByTestId("pov-head-hop-scan-btn"))
    expect(screen.getByTestId("pov-head-hop-badge").getAttribute("data-scan-revision")).toBe("1")
  })

  it("关闭场景切分重置开关后整章锁死同一 POV 并实时增加跨场景命中", () => {
    render(
      <PovHeadHopBadge
        content={buildSampleChapter()}
        initialPovCharacter="林青"
        knownCharacters={["林青", "苏婉", "陈默"]}
      />,
    )

    expect(screen.queryAllByTestId(/^pov-head-hop-finding-\d+$/)).toHaveLength(2)

    fireEvent.click(screen.getByTestId("pov-head-hop-reset-toggle"))
    expect(screen.getByTestId("pov-head-hop-scene-2").getAttribute("data-pov-character")).toBe("林青")
    expect(screen.queryAllByTestId(/^pov-head-hop-finding-\d+$/)).toHaveLength(3)
  })

  it("空正文展示空态；无越界正文展示零告警状态并保留人工复核声明", () => {
    const { rerender } = render(<PovHeadHopBadge content="   " />)
    expect(screen.getByTestId("pov-head-hop-empty-content")).toBeTruthy()
    expect(screen.getByTestId("pov-head-hop-manual-notice")).toBeTruthy()

    rerender(
      <PovHeadHopBadge
        content={'林青心想今夜月色正好。\n"苏婉肯定暗自庆幸吧。"林青淡淡笑道。'}
        initialPovCharacter="林青"
        knownCharacters={["林青", "苏婉"]}
      />,
    )
    expect(screen.getByTestId("pov-head-hop-clean")).toBeTruthy()
    expect(screen.getByTestId("pov-head-hop-manual-notice")).toBeTruthy()
  })

  it("组件源码静态隔离核查：绝不导入 secrecy-locks.ts、canon/** 或 cast-pov-balance.ts，且无 export default", () => {
    const componentSource = readFileSync(
      resolve(__dirname, "./pov-head-hop-badge.tsx"),
      "utf8",
    )
    expect(componentSource).not.toMatch(/export\s+default\b/)
    const importLines = componentSource
      .split(/\r?\n/)
      .filter((line) => /^\s*import\s+/.test(line))
      .join("\n")
    expect(importLines).not.toMatch(/secrecy-locks/)
    expect(importLines).not.toMatch(/canon\//)
    expect(importLines).not.toMatch(/cast-pov-balance/)
  })
})
