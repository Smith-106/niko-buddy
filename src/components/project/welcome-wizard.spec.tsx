// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import "@/i18n"
import * as localCliConfig from "@/lib/local-cli-config"
import {
  WELCOME_WIZARD_DEPTH_PROFILE_KEY,
  WELCOME_WIZARD_DISMISSED_KEY,
  WELCOME_WIZARD_FUNNEL_KEY,
  WELCOME_WIZARD_STEP_KEY,
  WELCOME_WIZARD_TONE_KEY,
  WelcomeWizard,
  readOnboardingFunnelMetrics,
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

    // 切回小说模式并验证 Step 1 开箱深度档位交互与漏斗持久化
    fireEvent.click(screen.getByTestId("welcome-wizard-mode-novel"))
    expect(useWikiStore.getState().novelMode).toBe(true)
    const deepCraftBtn = screen.getByTestId("welcome-wizard-depth-deep_craft")
    fireEvent.click(deepCraftBtn)
    expect(deepCraftBtn).toHaveAttribute("aria-pressed", "true")
    expect(localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)).toBe("deep_craft")
    expect(readOnboardingFunnelMetrics()?.selectedDepthProfile).toBe("deep_craft")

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
    expect(screen.getByTestId("welcome-wizard-shortcuts-hint")).toBeInTheDocument()
    expect(screen.queryByTestId("welcome-wizard-next")).not.toBeInTheDocument()
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBe("2")
    const funnelBeforeFinish = readOnboardingFunnelMetrics()
    expect(funnelBeforeFinish?.visitedSteps).toEqual([0, 1, 2])

    // 上一步回退到 Step 2
    fireEvent.click(screen.getByTestId("welcome-wizard-prev"))
    expect(screen.getByTestId("welcome-wizard-panel-step-2")).toBeInTheDocument()
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBe("1")

    // 重新挂载应恢复持久化步骤
    unmount()
    render(<WelcomeWizard onCreateProject={vi.fn()} onOpenProject={vi.fn()} />)
    expect(screen.getByTestId("welcome-wizard-panel-step-2")).toBeInTheDocument()

    // 在 Step 2 点击跳过：记录 skippedAt/skippedCount，不计入 completedAt
    fireEvent.click(screen.getByTestId("welcome-wizard-skip"))
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBe("1")
    expect(readOnboardingFunnelMetrics()?.skippedAt).toBeTruthy()
    expect(readOnboardingFunnelMetrics()?.skippedCount).toBe(1)
    expect(readOnboardingFunnelMetrics()?.completedAt).toBeUndefined()
    expect(screen.queryByTestId("welcome-wizard")).not.toBeInTheDocument()

    // 再次展开并前进到 Step 3 完成引导：记录 completedAt/completedCount
    fireEvent.click(screen.getByTestId("welcome-wizard-expand"))
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBeNull()
    expect(screen.getByTestId("welcome-wizard")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    expect(screen.getByTestId("welcome-wizard-panel-step-3")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-finish"))
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBe("1")
    expect(localStorage.getItem(WELCOME_WIZARD_FUNNEL_KEY)).toBeTruthy()
    expect(readOnboardingFunnelMetrics()?.completedAt).toBeTruthy()
    expect(readOnboardingFunnelMetrics()?.completedCount).toBe(1)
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

    // 点击重置引导回到 Step 1 并重置本地状态
    const onToneChange = vi.fn()
    cleanup()
    render(
      <WelcomeWizard
        onCreateProject={vi.fn()}
        onOpenProject={vi.fn()}
        onToneChange={onToneChange}
      />,
    )
    fireEvent.click(screen.getByTestId("welcome-wizard-tab-2"))
    expect(screen.getByTestId("welcome-wizard-panel-step-3")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-reset"))
    expect(screen.getByTestId("welcome-wizard-panel-step-1")).toBeInTheDocument()
    expect(onToneChange).toHaveBeenCalledWith("fantasy")
    expect(readOnboardingFunnelMetrics()?.resetCount).toBeGreaterThanOrEqual(1)

    // DoctorPanel 重启后（forceExpand=true），即便 hasRecentProjects=true 也自动展开向导
    cleanup()
    render(
      <WelcomeWizard
        onCreateProject={vi.fn()}
        onOpenProject={vi.fn()}
        hasRecentProjects
      />,
    )
    expect(screen.getByTestId("welcome-wizard")).toBeInTheDocument()

    // 收起引导（不写 dismissed，同时清除 forceExpand）
    fireEvent.click(screen.getByTestId("welcome-wizard-collapse"))
    expect(screen.queryByTestId("welcome-wizard")).not.toBeInTheDocument()
    expect(localStorage.getItem(WELCOME_WIZARD_DISMISSED_KEY)).toBeNull()
    expect(readOnboardingFunnelMetrics()?.forceExpand).toBeUndefined()

    resetWelcomeWizardStorage()
    expect(localStorage.getItem(WELCOME_WIZARD_STEP_KEY)).toBeNull()
  })

  it("Step 1 切 Wiki 模式更新 CTA，未点击时建项自动落盘默认基调/档位，Step 2 显示实时模型状态", () => {
    const onCreateProject = vi.fn()
    const onOpenProject = vi.fn()
    useWikiStore.setState({
      novelMode: false,
      llmConfig: { provider: "openai", apiKey: "sk-test-1234", model: "gpt-4o", baseUrl: "" } as never,
    })
    render(<WelcomeWizard onCreateProject={onCreateProject} onOpenProject={onOpenProject} />)
    expect(screen.getByTestId("welcome-wizard-create-btn").textContent).toContain("知识库")
    fireEvent.click(screen.getByTestId("welcome-wizard-create-btn"))
    expect(localStorage.getItem(WELCOME_WIZARD_TONE_KEY)).toBe("fantasy")
    expect(localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)).toBe("balanced_pro")
    expect(onCreateProject).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    const statusBadge = screen.getByTestId("welcome-wizard-llm-status")
    expect(statusBadge.textContent).toContain("gpt-4o")
    expect(readOnboardingFunnelMetrics()?.llmConfiguredAt).toBeTruthy()
  })

  it("Step 2 Antigravity (ACP) 卡片支持一键检测本机 agy 并展示就绪态或缺失提示", async () => {
    const detectSpy = vi
      .spyOn(localCliConfig, "detectLocalCliConfig")
      .mockResolvedValueOnce({
        installed: true,
        version: "1.6.2",
        path: "C:/bin/agy.exe",
        error: null,
      })
      .mockRejectedValueOnce(new Error("spawn ENOENT"))

    render(<WelcomeWizard onCreateProject={vi.fn()} onOpenProject={vi.fn()} />)
    fireEvent.click(screen.getByTestId("welcome-wizard-next"))

    const detectBtn = screen.getByTestId("welcome-wizard-detect-acp-btn")
    fireEvent.click(detectBtn)
    await waitFor(() => {
      expect(screen.getByTestId("welcome-wizard-acp-status").textContent).toContain("1.6.2")
    })
    expect(detectSpy).toHaveBeenCalledWith("antigravity-cli", { forceRefresh: true })

    // 二次检测失败时展示缺失提示而不崩溃
    fireEvent.click(detectBtn)
    await waitFor(() => {
      expect(screen.getByTestId("welcome-wizard-acp-status").textContent).toContain("agy")
    })
  })

  it("Wave 4B：Step 2 与 Step 3 的底层技术说明默认折叠收纳，展开可见架构与门控优先级", () => {
    render(<WelcomeWizard onCreateProject={vi.fn()} onOpenProject={vi.fn()} />)

    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    const step2Note = screen.getByTestId("welcome-wizard-step2-tech-note")
    expect(step2Note).not.toHaveAttribute("open")
    expect(step2Note.textContent).toContain("Antigravity (ACP)")
    expect(step2Note.textContent).toContain("外部 Agent 协作 (ACP)")

    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    const step3Note = screen.getByTestId("welcome-wizard-step3-tech-note")
    expect(step3Note).not.toHaveAttribute("open")
    expect(step3Note.textContent).toContain("Consistency (P0) > Anti-AI (P1) > Quality (P2)")
  })
})
