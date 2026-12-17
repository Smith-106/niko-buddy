// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import { L9CalibrationReportPanel } from "./l9-calibration-report-panel"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

describe("L9CalibrationReportPanel (read-only L9 report view)", () => {
  it("空输入显示占位提示，点击载入离线演示样本后渲染 PASS、指纹、分章门禁与 BT 排序", () => {
    render(<L9CalibrationReportPanel />)
    expect(screen.getByTestId("l9-empty-state")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("l9-load-demo-btn"))

    expect(screen.getByTestId("l9-demo-banner")).toBeInTheDocument()
    expect(screen.getByTestId("l9-verdict-badge")).toHaveTextContent("PASS")
    expect(screen.getByTestId("l9-book-median")).toHaveTextContent("9.30")
    expect(screen.getByTestId("l9-fingerprint")).toHaveTextContent("SHA-256:")
    expect(screen.getByTestId("l9-chapter-row-ch-01")).toBeInTheDocument()
    expect(screen.getByTestId("l9-pairwise-ranking")).toBeInTheDocument()
  })

  it("P0 一致性失败时展示 RELEASE_BLOCKED 与阻断原因，且非法 JSON 显式报错", () => {
    const blockedPayload = JSON.stringify({
      samples: [
        {
          chapterId: "ch-01",
          judgeModel: "judge-a",
          sampleIndex: 1,
          scores: { consistency: 9.5, character: 9.5, continuity: 9.5, thrill: 9.5, pacing: 9.5, pull: 9.5 },
        },
      ],
      mechanicalGates: [
        { chapterId: "ch-01", consistencyPassed: false, antiAiPassed: true, fullContextWindow: true },
      ],
    })

    render(<L9CalibrationReportPanel initialJson={blockedPayload} />)
    expect(screen.getByTestId("l9-verdict-badge")).toHaveTextContent("RELEASE_BLOCKED")
    expect(screen.getByTestId("l9-block-reasons")).toHaveTextContent("P0_CONSISTENCY_FAILED")

    fireEvent.change(screen.getByTestId("l9-json-input"), { target: { value: "{invalid json" } })
    expect(screen.getByTestId("l9-parse-error")).toBeInTheDocument()

    // JSON 合法但缺少 samples 数组
    fireEvent.change(screen.getByTestId("l9-json-input"), { target: { value: '{"mechanicalGates":[]}' } })
    expect(screen.getByTestId("l9-parse-error")).toBeInTheDocument()
  })
})
