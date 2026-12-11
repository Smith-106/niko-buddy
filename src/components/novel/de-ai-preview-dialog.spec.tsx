// @vitest-environment jsdom
import { useState, type ReactNode } from "react"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { cleanup } from "@testing-library/react"
import { render, screen, fireEvent, waitFor, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { DeAiMode } from "@/lib/novel/de-ai-adapter"

// mock UI 基础设施，避免 jsdom 下 Radix portal / 事件问题
const mockDialog = vi.fn((_props: { onOpenChange?: (next: boolean) => void }) => null)
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, onOpenChange }: { children?: ReactNode; onOpenChange?: (next: boolean) => void }) => {
    mockDialog({ onOpenChange })
    return children
  },
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled, variant, "data-testid": testId }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
    variant?: string
    "data-testid"?: string
  }) => (
    <button data-testid={testId} data-variant={variant} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}))

// mock MonacoDiffEditor，捕获透传 props
const mockDiff = vi.fn((_props: Record<string, unknown>) => null)
vi.mock("./monaco-diff-editor", () => ({
  MonacoDiffEditor: (props: Record<string, unknown>) => mockDiff(props),
}))

import { DeAiPreviewDialog } from "./de-ai-preview-dialog"

describe("DeAiPreviewDialog (RPC-2 / TASK-005)", () => {
  beforeEach(() => {
    mockDiff.mockClear()
    mockDialog.mockClear()
    setupDomGlobals()
  })

  afterEach(() => {
    cleanup()
  })

  it("将 source/candidate 透传给懒加载的 MonacoDiffEditor（original=source, modified=candidate）", async () => {
    render(
      <DeAiPreviewDialog
        open
        sourceContent="原始正文"
        candidateContent="去AI味稿"
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )
    await waitFor(() => expect(mockDiff).toHaveBeenCalledTimes(1))
    const callProps = mockDiff.mock.calls[0][0] as Record<string, unknown>
    expect(callProps.original).toBe("原始正文")
    expect(callProps.modified).toBe("去AI味稿")
  })

  it("调用 onOpenChange(false) 时关闭，其他值不关闭", () => {
    const onClose = vi.fn()
    renderToStaticMarkup(
      <DeAiPreviewDialog
        open
        sourceContent="a"
        candidateContent="b"
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={onClose}
      />,
    )
    const onOpenChange = mockDialog.mock.calls[0][0].onOpenChange
    onOpenChange?.(true)
    expect(onClose).not.toHaveBeenCalled()
    onOpenChange?.(false)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("保留 onApply / onSaveDraft / onClose props 契约", () => {
    const onApply = vi.fn()
    const onSaveDraft = vi.fn()
    const onClose = vi.fn()
    renderToStaticMarkup(
      <DeAiPreviewDialog
        open
        sourceContent="a"
        candidateContent="b"
        onApply={onApply}
        onSaveDraft={onSaveDraft}
        onClose={onClose}
      />,
    )
    // 契约存在性：组件接受这些 props 不抛错
    expect(onApply).not.toHaveBeenCalled()
  })

  it("渲染三模式切换器（detect / rewrite / edit），点击切换触发 onModeChange", () => {
    const onModeChange = vi.fn()
    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="改文"
        mode="rewrite"
        onModeChange={onModeChange}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    const detectTab = screen.getByTestId("de-ai-mode-detect")
    const rewriteTab = screen.getByTestId("de-ai-mode-rewrite")
    const editTab = screen.getByTestId("de-ai-mode-edit")

    expect(detectTab).toBeInTheDocument()
    expect(rewriteTab).toBeInTheDocument()
    expect(editTab).toBeInTheDocument()

    expect(rewriteTab).toHaveAttribute("aria-selected", "true")
    expect(detectTab).toHaveAttribute("aria-selected", "false")
    expect(editTab).toHaveAttribute("aria-selected", "false")

    fireEvent.click(detectTab)
    expect(onModeChange).toHaveBeenCalledWith("detect")

    fireEvent.click(editTab)
    expect(onModeChange).toHaveBeenCalledWith("edit")
  })

  it("detect 模式：零写回守卫 — 隐藏另存草稿与替换正文，仅展示关闭与不写回提示", () => {
    const onClose = vi.fn()
    const onApply = vi.fn()
    const onSaveDraft = vi.fn()

    const detectResult = {
      hits: [
        {
          id: "hit-1",
          term: "显而易见",
          category: "总结腔",
          tier: "1A" as const,
          startIndex: 0,
          endIndex: 4,
          suggestion: "删掉",
        },
      ],
      slopPenalty: 3.5,
      slopClass: "warn" as const,
      markedText: "【显而易见】，天色已晚。",
    }

    render(
      <DeAiPreviewDialog
        open
        sourceContent="显而易见，天色已晚。"
        candidateContent=""
        mode="detect"
        detectResult={detectResult}
        onModeChange={() => {}}
        onApply={onApply}
        onSaveDraft={onSaveDraft}
        onClose={onClose}
      />,
    )

    // 不可渲染 apply 与 save draft 按钮
    expect(screen.queryByTestId("de-ai-apply")).toBeNull()
    expect(screen.queryByTestId("de-ai-save-draft")).toBeNull()

    // 渲染关闭按钮并可点击
    const closeBtn = screen.getByTestId("de-ai-close")
    expect(closeBtn).toBeInTheDocument()
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledTimes(1)

    // 渲染仅检测模式不修改正文提示
    expect(screen.getByTestId("de-ai-detect-notice")).toBeInTheDocument()

    // 渲染命中词条与标记预览
    expect(screen.getByText("「显而易见」")).toBeInTheDocument()
    expect(screen.getByTestId("de-ai-marked-preview")).toHaveTextContent("【显而易见】，天色已晚。")

    // MonacoDiffEditor 不在 detect 模式渲染
    expect(mockDiff).not.toHaveBeenCalled()
  })

  it("edit 模式：锚点校验失败（ok: false）时禁用替换正文与另存草稿，仍允许取消", async () => {
    const onClose = vi.fn()
    const onApply = vi.fn()
    const onSaveDraft = vi.fn()

    const failedEditResult = {
      ok: false as const,
      markdown: "未完全替换的正文",
      applied: [],
      failed: [
        {
          id: "edit-1",
          originalText: "不存在的原文",
          replacementText: "新片段",
          note: "测试",
        },
        {
          id: "edit-2",
          originalText: "重复的原文",
          replacementText: "新片段2",
          note: "测试2",
        },
      ],
    }

    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="未完全替换的正文"
        mode="edit"
        editResult={failedEditResult}
        onModeChange={() => {}}
        onApply={onApply}
        onSaveDraft={onSaveDraft}
        onClose={onClose}
      />,
    )

    const applyBtn = screen.getByTestId("de-ai-apply")
    const saveDraftBtn = screen.getByTestId("de-ai-save-draft")
    const cancelBtn = screen.getByTestId("de-ai-cancel")

    // 校验失败时 apply 与 saveDraft 被禁用
    expect(applyBtn).toBeDisabled()
    expect(saveDraftBtn).toBeDisabled()
    expect(cancelBtn).not.toBeDisabled()

    // 点击取消依然有效
    fireEvent.click(cancelBtn)
    expect(onClose).toHaveBeenCalledTimes(1)

    // 状态提示条提示 2 处冲突
    const statusBanner = screen.getByTestId("de-ai-edit-status")
    expect(statusBanner).toHaveTextContent("2")

    // 依然渲染 Diff 供审阅
    await waitFor(() => expect(mockDiff).toHaveBeenCalledTimes(1))
  })

  it("edit 模式：锚点校验成功（ok: true）时允许替换正文与另存草稿", () => {
    const onClose = vi.fn()
    const onApply = vi.fn()
    const onSaveDraft = vi.fn()

    const successEditResult = {
      ok: true as const,
      markdown: "替换后的正文",
      applied: [
        {
          edit: {
            id: "edit-1",
            originalText: "AI味句子",
            replacementText: "自然句子",
          },
          backup: {
            itemId: "edit-1",
            targetPath: "",
            evidence: "",
            originalText: "AI味句子",
            replacementText: "自然句子",
            updatedAt: "",
          },
        },
      ],
    }

    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="替换后的正文"
        mode="edit"
        editResult={successEditResult}
        onModeChange={() => {}}
        onApply={onApply}
        onSaveDraft={onSaveDraft}
        onClose={onClose}
      />,
    )

    const applyBtn = screen.getByTestId("de-ai-apply")
    const saveDraftBtn = screen.getByTestId("de-ai-save-draft")

    expect(applyBtn).not.toBeDisabled()
    expect(saveDraftBtn).not.toBeDisabled()

    fireEvent.click(applyBtn)
    expect(onApply).toHaveBeenCalledTimes(1)

    fireEvent.click(saveDraftBtn)
    expect(onSaveDraft).toHaveBeenCalledTimes(1)
  })

  it("processing 为 true 时展示处理中状态且禁用模式切换按钮", () => {
    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent=""
        mode="rewrite"
        processing={true}
        onModeChange={() => {}}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    expect(screen.getByTestId("de-ai-mode-detect")).toBeDisabled()
    expect(screen.getByTestId("de-ai-mode-rewrite")).toBeDisabled()
    expect(screen.getByTestId("de-ai-mode-edit")).toBeDisabled()
  })

  it("RV-001: 处理中（processing）即使已有候选正文也禁用替换正文与另存草稿", () => {
    const onApply = vi.fn()
    const onSaveDraft = vi.fn()

    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="上一轮生成但已过期的候选正文"
        mode="rewrite"
        processing={true}
        onModeChange={() => {}}
        onApply={onApply}
        onSaveDraft={onSaveDraft}
        onClose={() => {}}
      />,
    )

    const applyBtn = screen.getByTestId("de-ai-apply")
    const saveDraftBtn = screen.getByTestId("de-ai-save-draft")
    expect(applyBtn).toBeDisabled()
    expect(saveDraftBtn).toBeDisabled()

    fireEvent.click(applyBtn)
    fireEvent.click(saveDraftBtn)
    expect(onApply).not.toHaveBeenCalled()
    expect(onSaveDraft).not.toHaveBeenCalled()
  })

  it("RV-002: edit 模式解析失败（editError=unparseable）→ 错误提示 + 禁用写回", () => {
    const onApply = vi.fn()
    const onSaveDraft = vi.fn()

    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent=""
        mode="edit"
        editResult={null}
        editError="unparseable"
        onModeChange={() => {}}
        onApply={onApply}
        onSaveDraft={onSaveDraft}
        onClose={() => {}}
      />,
    )

    expect(screen.getByTestId("de-ai-apply")).toBeDisabled()
    expect(screen.getByTestId("de-ai-save-draft")).toBeDisabled()

    const statusBanner = screen.getByTestId("de-ai-edit-status")
    expect(statusBanner).toHaveTextContent("无法解析")
    expect(statusBanner.className).toContain("destructive")
  })

  it("RV-002: edit 模式 0 处应用 → 无可应用提示 + 禁用写回", () => {
    const onApply = vi.fn()

    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="原文"
        mode="edit"
        editResult={{ ok: true as const, markdown: "原文", applied: [] }}
        onModeChange={() => {}}
        onApply={onApply}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    expect(screen.getByTestId("de-ai-apply")).toBeDisabled()
    expect(screen.getByTestId("de-ai-save-draft")).toBeDisabled()
    expect(screen.getByTestId("de-ai-edit-status")).toHaveTextContent("无可替换内容")

    fireEvent.click(screen.getByTestId("de-ai-apply"))
    expect(onApply).not.toHaveBeenCalled()
  })

  it("RV-005: 命中词条的 category / tier / suggestion 经 i18n 渲染（无硬编码中文 span）", () => {
    const detectResult = {
      hits: [
        {
          id: "hit-1",
          term: "既紧张又兴奋",
          category: "机械词",
          tier: "slop" as const,
          startIndex: 1,
          endIndex: 7,
          suggestion: "建议删除或替换为具体生动的描写",
        },
      ],
      slopPenalty: 4,
      slopClass: "warn" as const,
      markedText: "他【既紧张又兴奋】。",
    }

    render(
      <DeAiPreviewDialog
        open
        sourceContent="他既紧张又兴奋。"
        candidateContent=""
        mode="detect"
        detectResult={detectResult}
        onModeChange={() => {}}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    // 机械层 tier 徽标走 i18n key（zh: 机械层），不是原始 tier 值 "slop"
    expect(screen.getByText("机械层")).toBeInTheDocument()
    expect(screen.queryByText("Tier slop")).toBeNull()
    // slopClass 徽标同样走 i18n
    expect(screen.getByText("需注意")).toBeInTheDocument()
  })

  it("RV-005: 锚点冲突只由 i18n 文案表达，不再有硬编码「处冲突」span", () => {
    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="改文"
        mode="edit"
        editResult={{
          ok: false as const,
          markdown: "改文",
          applied: [],
          failed: [{ id: "edit-1", originalText: "甲", replacementText: "乙" }],
        }}
        onModeChange={() => {}}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    const statusBanner = screen.getByTestId("de-ai-edit-status")
    expect(statusBanner).toHaveTextContent("存在 1 处锚点定位冲突")
    expect(statusBanner).not.toHaveTextContent("(1 处冲突)")
  })
})

describe("DeAiPreviewDialog 模式切换：从 detect 点回 rewrite", () => {
  it("detect 态下点击 rewrite 标签回调 onModeChange('rewrite')（不只 detect/edit 两个方向）", () => {
    const onModeChange = vi.fn()
    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="改文"
        mode="detect"
        onModeChange={onModeChange}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    const rewriteTab = screen.getByTestId("de-ai-mode-rewrite")
    expect(rewriteTab).toHaveAttribute("aria-selected", "false")

    fireEvent.click(rewriteTab)

    expect(onModeChange).toHaveBeenCalledTimes(1)
    expect(onModeChange).toHaveBeenCalledWith("rewrite")
  })

  it("SPEC-A2: detect 模式渲染 tierAudit、repeatedOpenings(H11) 与 distanceRepetitions(X20) 结构信号", () => {
    const detectResult = {
      hits: [],
      slopPenalty: 2.5,
      slopClass: "warn" as const,
      markedText: "正文预览",
      tierAudit: {
        tier1a: { hitCount: 2, weightedSum: 2.4, densityPer1000: 1.5, subscore: 3.2, weight: 0.75, hits: [] },
        tier1b: { hitCount: 1, weightedSum: 0.8, densityPer1000: 0.8, verbosityRatio: 0.25, subscore: 1.3, weight: 0.25, hits: [] },
        combinedWeightedScore: 2.73,
        summary: "1A指纹词子分 3.2/10（权重0.75），1B啰嗦清晰度子分 1.3/10（权重0.25，长句占比 25%），加权总分 2.73/10。",
      },
      repeatedOpenings: [
        { opening: "陈砚站在", count: 3, paragraphs: [1, 2, 4], ratio: 0.6 },
      ],
      distanceRepetitions: [
        { phrase: "窗外的铜铃轻响不停", count: 2, paragraphs: [1, 4], maxParaGap: 3 },
      ],
    }

    render(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent=""
        mode="detect"
        detectResult={detectResult}
        onModeChange={() => {}}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )

    const panel = screen.getByTestId("de-ai-structural-signals")
    expect(panel).toBeInTheDocument()
    expect(screen.getByTestId("de-ai-tier-audit")).toHaveTextContent("分级审计：1A 指纹词 3.2/10（2 处）· 1B 清晰度 1.3/10（1 处，长句占比 25%）")
    expect(screen.getByTestId("de-ai-repeated-openings")).toHaveTextContent("同章段首重复")
    expect(screen.getByTestId("de-ai-repeated-openings")).toHaveTextContent("「陈砚站在」×3（第 1、2、4 段）")
    expect(screen.getByTestId("de-ai-distance-repetitions")).toHaveTextContent("跨段远距句式重复")
    expect(screen.getByTestId("de-ai-distance-repetitions")).toHaveTextContent("「窗外的铜铃轻响不停」×2（跨 3 段）")
  })
})

describe("DeAiPreviewDialog — DISC-011 & DISC-015", () => {
  beforeEach(() => {
    cleanup()
    mockDiff.mockClear()
    mockDialog.mockClear()
    setupDomGlobals()
  })

  afterEach(() => {
    cleanup()
  })

  it("DISC-015: WAI-ARIA tablist/tabpanel 关联、roving tabIndex 与 ArrowLeft/ArrowRight/Home/End 键盘导航", async () => {
    function Harness({ processing = false }: { processing?: boolean }) {
      const [mode, setMode] = useState<DeAiMode>("detect")
      return (
        <DeAiPreviewDialog
          open
          sourceContent="原文内容"
          candidateContent="改写内容"
          mode={mode}
          processing={processing}
          onModeChange={setMode}
          onApply={() => {}}
          onSaveDraft={() => {}}
          onClose={() => {}}
        />
      )
    }

    render(<Harness />)

    const tablist = screen.getByRole("tablist")
    expect(tablist).toHaveAttribute("aria-orientation", "horizontal")

    const detectTab = screen.getByTestId("de-ai-mode-detect")
    const rewriteTab = screen.getByTestId("de-ai-mode-rewrite")
    const editTab = screen.getByTestId("de-ai-mode-edit")
    const initialPanel = screen.getByRole("tabpanel")

    expect(detectTab).toHaveAttribute("aria-selected", "true")
    expect(detectTab).toHaveAttribute("tabindex", "0")
    expect(detectTab.id).toBeTruthy()
    expect(detectTab).toHaveAttribute("aria-controls", initialPanel.id)
    expect(initialPanel).toHaveAttribute("aria-labelledby", detectTab.id)
    expect(rewriteTab).toHaveAttribute("tabindex", "-1")
    expect(rewriteTab).not.toHaveAttribute("aria-controls")
    expect(editTab).toHaveAttribute("tabindex", "-1")
    expect(editTab).not.toHaveAttribute("aria-controls")

    // ArrowRight: detect -> rewrite
    detectTab.focus()
    fireEvent.keyDown(detectTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(rewriteTab)
    expect(rewriteTab).toHaveAttribute("aria-selected", "true")
    expect(rewriteTab).toHaveAttribute("tabindex", "0")
    expect(detectTab).toHaveAttribute("tabindex", "-1")
    const rewritePanel = screen.getByRole("tabpanel")
    expect(rewriteTab).toHaveAttribute("aria-controls", rewritePanel.id)
    expect(rewritePanel).toHaveAttribute("aria-labelledby", rewriteTab.id)
    await waitFor(() => expect(mockDiff).toHaveBeenCalled())

    // End -> edit
    fireEvent.keyDown(rewriteTab, { key: "End" })
    expect(document.activeElement).toBe(editTab)
    expect(editTab).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", editTab.id)

    // ArrowRight wrap -> detect
    fireEvent.keyDown(editTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(detectTab)
    expect(detectTab).toHaveAttribute("aria-selected", "true")

    // ArrowLeft wrap -> edit
    fireEvent.keyDown(detectTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(editTab)
    expect(editTab).toHaveAttribute("aria-selected", "true")

    // Home -> detect
    fireEvent.keyDown(editTab, { key: "Home" })
    expect(document.activeElement).toBe(detectTab)
    expect(detectTab).toHaveAttribute("aria-selected", "true")
  })

  it("DISC-011/015: open=false 不挂载 MonacoDiffEditor；processing=true 时键盘不切换模式", () => {
    const onModeChange = vi.fn()
    const { rerender } = render(
      <DeAiPreviewDialog
        open={false}
        sourceContent="原文"
        candidateContent="改文"
        mode="rewrite"
        onModeChange={onModeChange}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )
    expect(mockDiff).not.toHaveBeenCalled()
    expect(screen.getByTestId("de-ai-mode-rewrite")).not.toHaveAttribute("aria-controls")

    rerender(
      <DeAiPreviewDialog
        open
        sourceContent="原文"
        candidateContent="改文"
        mode="rewrite"
        processing
        onModeChange={onModeChange}
        onApply={() => {}}
        onSaveDraft={() => {}}
        onClose={() => {}}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("de-ai-mode-rewrite"), { key: "ArrowRight" })
    expect(onModeChange).not.toHaveBeenCalled()
  })
})
