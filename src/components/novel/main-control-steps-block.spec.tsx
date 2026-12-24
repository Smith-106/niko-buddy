// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { MainControlStepsBlock } from "./main-control-steps-block"

expect.extend(jestDomMatchers)

afterEach(() => {
  cleanup()
  useWikiStore.setState({ activeView: "wiki" })
})

describe("MainControlStepsBlock Antigravity subagent UX", () => {
  it("renders unclipped subagent approval preview and clickable Switch to Antigravity ACP Panel button", () => {
    const setActiveView = vi.fn()
    useWikiStore.setState({ activeView: "wiki", setActiveView } as never)
    const longPreview = `${"配额已用 1/4\n".repeat(40)}尾部关键合规信息`

    render(
      <MainControlStepsBlock
        steps={[
          {
            callId: "call-agy-1",
            name: "delegate_antigravity_subagent",
            params: { task: "审校第 8 章" },
            status: "approval_required",
            preview: longPreview,
            at: 1000,
          },
        ]}
        onApproveStep={vi.fn()}
        onRejectStep={vi.fn()}
      />,
    )

    expect(screen.getByTestId("main-control-step-approval-call-agy-1")).toHaveTextContent(
      "尾部关键合规信息",
    )
    fireEvent.click(screen.getByTestId("main-control-step-open-acp-call-agy-1"))
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })

  it("styles BUDGET_EXCEEDED result as warning badge (not green done) with direct B2 ACP jump CTA", () => {
    const setActiveView = vi.fn()
    useWikiStore.setState({ activeView: "wiki", setActiveView } as never)

    render(
      <MainControlStepsBlock
        steps={[
          {
            callId: "call-agy-2",
            name: "maintenance_ops_studio",
            params: { action: "delegate_antigravity_subagent", task: "审校第 9 章" },
            status: "done",
            result: JSON.stringify({
              ok: false,
              status: "BUDGET_EXCEEDED",
              error: "本轮子智能体预算已达上限，请切换至 Antigravity ACP 面板继续",
            }),
            at: 2000,
          },
        ]}
      />,
    )

    expect(screen.getByTestId("main-control-step-status-call-agy-2")).toHaveAttribute(
      "data-status",
      "budget_exceeded",
    )
    expect(screen.getByTestId("main-control-step-budget-warning-call-agy-2")).toHaveTextContent(
      "Antigravity ACP 面板",
    )
    fireEvent.click(screen.getByTestId("main-control-step-open-acp-call-agy-2"))
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })
})
