// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import "@/i18n"
import {
  WELCOME_WIZARD_DISMISSED_KEY,
  WELCOME_WIZARD_STEP_KEY,
  WELCOME_WIZARD_TONE_KEY,
  WelcomeWizard,
  resetWelcomeWizardStorage,
} from "./welcome-wizard"
import { useWikiStore } from "@/stores/wiki-store"

describe("WelcomeWizard", () => {
  beforeEach(() => {
    resetWelcomeWizardStorage()
    useWikiStore.getState().setNovelMode(true)
  })

  afterEach(() => {
    cleanup()
    resetWelcomeWizardStorage()
    vi.restoreAllMocks()
  })

  it("Step 1 默认展开：支持模式切换、题材基调持久化与新建/打开目录入口", () => {
    const onCreateProject = vi.fn()
    const onOpenProject = vi.fn()
    const onToneChange = vi.fn()

    render(
      <WelcomeWizard
        onCreateProject={onCreateProject}
        onOpenProject={onOpenProject}
        onToneChange={onToneChange}
      />,
    )

    expect(screen.getByTestId("welcome-wizard-panel-step-1")).toBeInTheDocument()
    expect(screen.getByTestId("welcome-wizard-prev")).toBeDisabled()

    // 切换创作模式与题材基调
    fireEvent.click(screen.getByTestId("welcome-wizard-mode-wiki"))
    expect(useWikiStore.getState().novelMode).toBe(false)

    fireEvent.click(screen.getByTestId("welcome-wizard-tone-mystery"))
    expect(onToneChange).toHaveBeenCalledWith("mystery")
    expect(localStorage.getItem(WELCOME_WIZARD_TONE_KEY)).toBe("mystery")

    // 新建/打开项目回调
    fireEvent.click(screen.getByTestId("welcome-wizard-create-btn"))
    expect(onCreateProject).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("welcome-wizard-open-btn"))
    expect(onOpenProject).toHaveBeenCalledTimes(1)
  })

  it("Step 2 明确区分自有 API Key 与零 Key 官方 ACP（无 Node Gateway），并透传 onConfigureLlm", () => {
    const onConfigureLlm = vi.fn()
    const onCreateProject = vi.fn()

    render(
      <WelcomeWizard
        onCreateProject={onCreateProject}
        onOpenProject={vi.fn()}
        onConfigureLlm={onConfigureLlm}
      />,
    )

    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    const step2Panel = screen.getByTestId("welcome-wizard-panel-step-2")
    expect(step2Panel).toBeInTheDocument()
    expect(step2Panel.textContent).toContain("Antigravity (ACP)")
    expect(step2Panel.textContent).toContain("零 Node Gateway")
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBe("1")

    fireEvent.click(screen.getByTestId("welcome-wizard-own-key-btn"))
    expect(onConfigureLlm).toHaveBeenCalledTimes(1)
    expect(onCreateProject).not.toHaveBeenCalled()
  })

  it("Step 3 展示 Draft-first 保障说明，支持上一步/步骤持久化/完成并隐藏", () => {
    const { unmount } = render(
      <WelcomeWizard onCreateProject={vi.fn()} onOpenProject={vi.fn()} />,
    )

    // 前进到 Step 3
    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    const step3Panel = screen.getByTestId("welcome-wizard-panel-step-3")
    expect(step3Panel).toBeInTheDocument()
    expect(step3Panel.textContent).toContain("Consistency (P0) > Anti-AI (P1) > Quality (P2)")
    expect(screen.queryByTestId("welcome-wizard-next")).not.toBeInTheDocument()
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBe("2")

    // 上一步回退到 Step 2
    fireEvent.click(screen.getByTestId("welcome-wizard-prev"))
    expect(screen.getByTestId("welcome-wizard-panel-step-2")).toBeInTheDocument()
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBe("1")

    // 重新挂载应恢复持久化步骤
    unmount()
    render(<WelcomeWizard onCreateProject={vi.fn()} onOpenProject={vi.fn()} />)
    expect(screen.getByTestId("welcome-wizard-panel-step-2")).toBeInTheDocument()

    // 完成并隐藏引导
    fireEvent.click(screen.getByTestId("welcome-wizard-finish"))
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBe("1")
    expect(screen.queryByTestId("welcome-wizard")).not.toBeInTheDocument()
    expect(screen.getByTestId("welcome-wizard-expand")).toBeInTheDocument()

    // 再次展开清除隐藏标志
    fireEvent.click(screen.getByTestId("welcome-wizard-expand"))
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBeNull()
    expect(screen.getByTestId("welcome-wizard")).toBeInTheDocument()
  })

  it("有最近项目时默认收起为快捷入口，点击展开并支持 resetWelcomeWizardStorage 重置", () => {
    render(
      <WelcomeWizard
        onCreateProject={vi.fn()}
        onOpenProject={vi.fn()}
        hasRecentProjects
      />,
    )

    expect(screen.queryByTestId("welcome-wizard")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-expand"))
    expect(screen.getByTestId("welcome-wizard")).toBeInTheDocument()

    // 点击标签直达 Step 3
    fireEvent.click(screen.getByTestId("welcome-wizard-tab-2"))
    expect(screen.getByTestId("welcome-wizard-panel-step-3")).toBeInTheDocument()

    // 收起引导（不写 dismissed）
    fireEvent.click(screen.getByTestId("welcome-wizard-collapse"))
    expect(screen.queryByTestId("welcome-wizard")).not.toBeInTheDocument()
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBeNull()

    resetWelcomeWizardStorage()
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBeNull()
  })
})
