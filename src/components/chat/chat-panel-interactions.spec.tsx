// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  act,
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils"
import type { FileEditAction, FileEditResult } from "@/lib/novel/tools"
import type { LlmConfig, ProviderConfigs, SavedModel } from "@/stores/wiki-store"
import {
  ChapterAdoptionUnavailableError,
  getChapterWriteCoordinator,
  resetChapterWriteCoordinator,
} from "@/components/layout/preview-panel-helpers"

interface MockWikiStoreState {
  providerConfigs: ProviderConfigs
  setActiveSettingsCategory: ReturnType<typeof vi.fn> | undefined
  setActiveView: ReturnType<typeof vi.fn> | undefined
  setSelectedFile: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => {
  const wikiState: MockWikiStoreState = {
    providerConfigs: {},
    setActiveSettingsCategory: vi.fn(),
    setActiveView: vi.fn(),
    setSelectedFile: vi.fn(),
  }
  return {
    wikiState,
    resolveChatEditTarget: vi.fn(),
    readSelectedChapterNumberForFile: vi.fn(),
    findChapterFileByNumber: vi.fn(),
    validateStructuredChapterEditResult: vi.fn(),
    normalizeChapterEditFile: vi.fn(),
    writeDraft: vi.fn(),
    readFile: vi.fn(),
    streamChat: vi.fn(),
    streamChatWithFailover: vi.fn(),
    resolveUserVisibleReasoning: vi.fn((..._args: unknown[]) => "reasoning"),
    refreshProjectState: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      <T,>(selector: (s: MockWikiStoreState) => T) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/lib/llm-config/llm-presets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-config/llm-presets")>()
  return {
    ...actual,
    LLM_PRESETS: [
      { id: "openai", label: "OpenAI Preset" },
      { id: "nolabel", label: "" },
    ],
  }
})

vi.mock("@/lib/novel/chapter", () => ({
  readSelectedChapterNumberForFile: (...args: unknown[]) => mocks.readSelectedChapterNumberForFile(...args),
  findChapterFileByNumber: (...args: unknown[]) => mocks.findChapterFileByNumber(...args),
  normalizeChapterEditFile: (...args: unknown[]) => mocks.normalizeChapterEditFile(...args),
  writeDraft: (...args: unknown[]) => mocks.writeDraft(...args),
}))
vi.mock("@/lib/novel/control-plane", () => ({
  resolveChatEditTarget: (...args: unknown[]) => mocks.resolveChatEditTarget(...args),
  validateStructuredChapterEditResult: (...args: unknown[]) => mocks.validateStructuredChapterEditResult(...args),
}))

vi.mock("@/commands/fs", () => ({
  readFile: (...args: unknown[]) => mocks.readFile(...args),
}))

vi.mock("@/lib/llm-client", () => ({
  streamChat: (...args: unknown[]) => mocks.streamChat(...args),
  streamChatWithFailover: (...args: unknown[]) => mocks.streamChatWithFailover(...args),
}))

vi.mock("@/lib/user-visible-reasoning", () => ({
  resolveUserVisibleReasoning: (...args: unknown[]) => mocks.resolveUserVisibleReasoning(...args),
}))

vi.mock("@/lib/project-refresh", () => ({
  refreshProjectState: (...args: unknown[]) => mocks.refreshProjectState(...args),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.warn(...args),
      info: (...args: unknown[]) => mocks.info(...args),
    },
  }
})

import { FileEditPreview } from "./file-edit-preview"
import { ChatModelSelector } from "./chat-model-selector"
import { runChatEditMode, type ChatEditModeContext } from "./chat-panel-edit-mode"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  setupDomGlobals()
  vi.clearAllMocks()
  resetChapterWriteCoordinator()
  mocks.wikiState.providerConfigs = {}
  mocks.wikiState.setActiveSettingsCategory = vi.fn()
  mocks.wikiState.setActiveView = vi.fn()
  mocks.wikiState.setSelectedFile = vi.fn()
  mocks.resolveUserVisibleReasoning.mockReturnValue("reasoning")
  mocks.readSelectedChapterNumberForFile.mockResolvedValue(3)
  mocks.writeDraft.mockResolvedValue({
    id: "draft_1",
    chapterName: "第3章",
    content: "新正文",
    createdAt: 1,
    status: "draft",
  })
  mocks.refreshProjectState.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// ══════════════════════════════════════════════════════════════════════════════
// 1. FileEditPreview
// ══════════════════════════════════════════════════════════════════════════════

describe("FileEditPreview coverage", () => {
  const editA: FileEditAction = { filePath: "wiki/ch1.md", search: "old-1\nold-2", replace: "new-1\nnew-2" }
  const editB: FileEditAction = { filePath: "wiki/ch2.md", search: "second-old", replace: "second-new" }
  const editC: FileEditAction = { filePath: "wiki/ch3.md", search: "third-old", replace: "third-new" }

  function rowButtons(container: HTMLElement, index: number): HTMLButtonElement[] {
    const row = container.querySelector(`[data-edit-index="${index}"]`) as HTMLElement
    return Array.from(row.querySelectorAll("button")) as HTMLButtonElement[]
  }

  it("覆盖展开/折叠、编辑保存与取消、单条忽略、全部忽略、edits 增删与原地变异回退", () => {
    const onDismiss = vi.fn()
    const onApply = vi.fn(async (): Promise<FileEditResult[]> => [])

    const { container, rerender } = render(
      <FileEditPreview edits={[editA, editB]} onApply={onApply} onDismiss={onDismiss} />,
    )

    expect(screen.getByText("AI 建议修改 2 处")).toBeInTheDocument()
    // 展开再折叠
    fireEvent.click(rowButtons(container, 0)[0]!)
    expect(screen.getByText("old-1")).toBeInTheDocument()
    expect(screen.getByText("new-2")).toBeInTheDocument()
    fireEvent.click(rowButtons(container, 0)[0]!)
    expect(screen.queryByText("old-1")).toBeNull()

    // 编辑→修改→取消
    fireEvent.click(rowButtons(container, 0)[2]!)
    expect(screen.getByText("wiki/ch1.md — 编辑替换内容")).toBeInTheDocument()
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "temp-edit" } })
    fireEvent.click(screen.getByText("取消"))
    expect(screen.queryByText("wiki/ch1.md — 编辑替换内容")).toBeNull()

    // 编辑→修改→确认
    fireEvent.click(rowButtons(container, 0)[2]!)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "saved-edit" } })
    fireEvent.click(screen.getByText("确认"))

    // 单条忽略后 pendingCount === 1，隐藏全部应用按钮
    fireEvent.click(rowButtons(container, 1)[3]!)
    expect(screen.getByText("wiki/ch2.md (已忽略)")).toBeInTheDocument()
    expect(screen.queryByText(/全部应用/)).toBeNull()

    // 全部忽略
    fireEvent.click(screen.getByText("全部忽略"))
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // 展开第 0 行并缩短 edits / 再拉长 edits（applied=true）触发 useEffect 剪枝与补齐
    fireEvent.click(rowButtons(container, 0)[0]!)
    rerender(<FileEditPreview edits={[editA]} onApply={onApply} onDismiss={onDismiss} />)
    rerender(<FileEditPreview edits={[editA, editB]} applied onApply={onApply} onDismiss={onDismiss} />)
    expect(screen.getByText(/✓ wiki\/ch2\.md/)).toBeInTheDocument()

    // 原地 push 新项（不改 edits 引用）命中 fallbackItemState
    cleanup()
    const mutableEdits = [editA]
    const viewMut = render(
      <FileEditPreview edits={mutableEdits} onApply={onApply} onDismiss={onDismiss} />,
    )
    mutableEdits.push(editB)
    viewMut.rerender(<FileEditPreview edits={mutableEdits} onApply={onApply} onDismiss={vi.fn()} />)
    fireEvent.click(rowButtons(viewMut.container, 1)[2]!)
    expect(screen.getByText("wiki/ch2.md — 编辑替换内容")).toBeInTheDocument()
  })

  it("单条应用全分支：applying 态禁用与防重入、routedToDraft、单条失败/重试/异常、部分应用后行内展开", async () => {
    const firstDeferred = deferred<FileEditResult[]>()
    const onApply = vi.fn<(_edits: FileEditAction[]) => Promise<FileEditResult[]>>()
    onApply.mockReturnValueOnce(firstDeferred.promise)

    const { container } = render(
      <FileEditPreview edits={[editA, editB, editC]} onApply={onApply} onDismiss={vi.fn()} />,
    )

    // 先编辑第一条，验证应用时带 editedReplace
    fireEvent.click(rowButtons(container, 0)[2]!)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "edited-A" } })
    fireEvent.click(screen.getByText("确认"))

    // 发起单条应用，处于 applying 状态（Loader2 + 按钮禁用 + 防重入）
    fireEvent.click(rowButtons(container, 0)[1]!)
    expect(screen.getByText("应用中…")).toBeInTheDocument()
    expect(screen.getByText("全部应用 (2)").closest("button")?.disabled).toBe(true)

    // 决议为 routedToDraft 成功结果；主视图仍含 pending 项，A 行显示为已应用且可展开 diff
    await act(async () => {
      firstDeferred.resolve([{ filePath: editA.filePath, success: true, routedToDraft: true }])
    })
    expect(onApply).toHaveBeenCalledWith([{ ...editA, replace: "edited-A" }])
    expect(screen.getByText("已入草稿箱")).toBeInTheDocument()
    fireEvent.click(screen.getByText(/✓ wiki\/ch1\.md/))
    expect(screen.getByText("edited-A")).toBeInTheDocument()

    // 第二条应用抛错 → 显示失败行与重试按钮，展开 diff 后点击重试（返回空数组 → result=undefined 视为 applied）
    onApply.mockRejectedValueOnce(new Error("fs denied"))
    fireEvent.click(rowButtons(container, 1)[1]!)
    await waitFor(() => {
      expect(screen.getByText("(fs denied)")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText(/! wiki\/ch2\.md/))
    expect(screen.getByText("second-old")).toBeInTheDocument()

    onApply.mockResolvedValueOnce([])
    fireEvent.click(screen.getByRole("button", { name: "重试" }))
    await waitFor(() => {
      expect(screen.getByText(/✓ wiki\/ch2\.md/)).toBeInTheDocument()
    })
  })

  it("全部应用与 ProcessedEditsSummary 全分支：全部失败、部分失败、全成功、撤销成功/返回 false/抛错、无 onUndo", async () => {
    // 1. 全部应用抛错 → 进入 ProcessedEditsSummary（allFailed 红色态）→ 单条重试成功（partial 警告态）
    const onApply = vi.fn<(_edits: FileEditAction[]) => Promise<FileEditResult[]>>()
    onApply.mockRejectedValueOnce(new Error("batch crash"))
    const onUndo = vi.fn<(_res: FileEditResult) => Promise<boolean>>()

    render(
      <FileEditPreview edits={[editA, editB]} onApply={onApply} onDismiss={vi.fn()} onUndo={onUndo} />,
    )
    fireEvent.click(screen.getByText("全部应用 (2)"))
    expect(await screen.findByText("应用失败 2 条修改")).toBeInTheDocument()
    expect(screen.getAllByText("(batch crash)")).toHaveLength(2)

    // 在 summary 中展开第一条失败项查看 diff
    fireEvent.click(screen.getByText(/! wiki\/ch1\.md/))
    expect(screen.getByText("old-1")).toBeInTheDocument()

    // 重试第一条：成功且携带 originalContent → 变为部分失败（1 成功 1 失败）并出现撤销按钮
    onApply.mockResolvedValueOnce([
      { filePath: editA.filePath, success: true, originalContent: "before-a" },
    ])
    fireEvent.click(screen.getAllByRole("button", { name: "重试" })[0]!)
    expect(await screen.findByText("已应用 1 条，失败 1 条")).toBeInTheDocument()

    // 撤销第 1 次：返回 false → 保持未撤销状态
    onUndo.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByRole("button", { name: "撤销" }))
    await waitFor(() => expect(onUndo).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("(已撤销)")).toBeNull()

    // 撤销第 2 次：抛错 → logger.warn 并恢复按钮
    onUndo.mockRejectedValueOnce(new Error("undo failed"))
    fireEvent.click(screen.getByRole("button", { name: "撤销" }))
    await waitFor(() => {
      expect(mocks.warn).toHaveBeenCalledWith(
        "file-edit-preview",
        "undo failed",
        expect.objectContaining({ error: "undo failed" }),
      )
    })

    // 撤销第 3 次：挂起中显示 undoing 态，resolve true 后显示 (已撤销) 且隐藏撤销按钮
    const undoDef = deferred<boolean>()
    onUndo.mockReturnValueOnce(undoDef.promise)
    const undoBtn = screen.getByRole("button", { name: "撤销" }) as HTMLButtonElement
    fireEvent.click(undoBtn)
    expect(undoBtn.disabled).toBe(true)
    await act(async () => {
      undoDef.resolve(true)
    })
    expect(screen.getByText("(已撤销)")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull()

    // 重试第二条返回 routedToDraft（无 originalContent）→ 进入全成功态，且因 routedToDraft 仍支持撤销
    onApply.mockResolvedValueOnce([
      { filePath: editB.filePath, success: true, routedToDraft: true },
    ])
    fireEvent.click(screen.getByRole("button", { name: "重试" }))
    expect(await screen.findByText("已处理 2 条修改")).toBeInTheDocument()
    expect(screen.getByText("已入草稿箱")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "撤销" })).toBeInTheDocument()

    // 2. 全部应用混合成功/失败/忽略 + 无 onUndo + editedReplace
    cleanup()
    const mixApply = vi.fn(async (): Promise<FileEditResult[]> => [
      { filePath: editB.filePath, success: true },
      { filePath: editC.filePath, success: false, error: "mismatch" },
    ])
    const viewMix = render(
      <FileEditPreview edits={[editA, editB, editC]} onApply={mixApply} onDismiss={vi.fn()} />,
    )
    // 忽略 A、编辑 B 后点击全部应用
    fireEvent.click(rowButtons(viewMix.container, 0)[3]!)
    fireEvent.click(rowButtons(viewMix.container, 1)[2]!)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "b-custom" } })
    fireEvent.click(screen.getByText("确认"))
    fireEvent.click(screen.getByText("全部应用 (2)"))
    expect(await screen.findByText("已应用 1 条，失败 1 条")).toBeInTheDocument()
    expect(mixApply).toHaveBeenCalledWith([{ ...editB, replace: "b-custom" }, editC])
    // 已忽略的 A 显示 ✗
    expect(screen.getByText(/✗ wiki\/ch1\.md/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull()

    // 3. 初始 applied=true 直接展示 summary
    cleanup()
    render(<FileEditPreview edits={[editA]} onApply={vi.fn(async () => [])} onDismiss={vi.fn()} applied />)
    expect(screen.getByText("已处理 1 条修改")).toBeInTheDocument()

    // 4. 全部应用抛出异常 + 空数组结果回退 + 原地变异 edits 后执行全部应用
    cleanup()
    const throwAll = vi.fn(async (): Promise<FileEditResult[]> => {
      throw new Error("batch disk io error")
    })
    const mutEdits: FileEditAction[] = [editA]
    const viewThrow = render(
      <FileEditPreview edits={mutEdits} onApply={throwAll} onDismiss={vi.fn()} />,
    )
    mutEdits.push(editB)
    viewThrow.rerender(<FileEditPreview edits={mutEdits} onApply={throwAll} onDismiss={vi.fn()} />)
    fireEvent.click(screen.getByText("全部应用 (2)"))
    expect(await screen.findByText("应用失败 2 条修改")).toBeInTheDocument()
    expect(screen.getAllByText(/batch disk io error/).length).toBeGreaterThanOrEqual(2)

    // 5. onApply 返回空数组时（result=undefined）单条与全部应用均视作已应用
    cleanup()
    const emptyApply = vi.fn(async (): Promise<FileEditResult[]> => [])
    const mutEmpty: FileEditAction[] = [editA]
    const viewEmpty = render(
      <FileEditPreview edits={mutEmpty} onApply={emptyApply} onDismiss={vi.fn()} />,
    )
    mutEmpty.push(editB)
    viewEmpty.rerender(<FileEditPreview edits={mutEmpty} onApply={emptyApply} onDismiss={vi.fn()} />)
    fireEvent.click(screen.getByText("全部应用 (2)"))
    expect(await screen.findByText("已处理 2 条修改")).toBeInTheDocument()

    cleanup()
    const viewEmptyOne = render(
      <FileEditPreview edits={[editA]} onApply={emptyApply} onDismiss={vi.fn()} />,
    )
    fireEvent.click(rowButtons(viewEmptyOne.container, 0)[1]!)
    expect(await screen.findByText("已处理 1 条修改")).toBeInTheDocument()
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 2. ChatModelSelector
// ══════════════════════════════════════════════════════════════════════════════

describe("ChatModelSelector coverage", () => {
  function saved(id: string, name: string, model: string): SavedModel {
    return { id, name, model, createdAt: 1 }
  }

  function makeProviderConfigs(): ProviderConfigs {
    return {
      openai: { enabled: true, savedModels: [saved("m1", "GPT-4o", "gpt-4o")] },
      nolabel: { enabled: true, label: "Config Label", savedModels: [saved("m2", "Claude 4", "claude-4")] },
      barekey: { enabled: true, savedModels: [saved("m3", "Gemini", "gemini-2")] },
      disabledBuiltin: { enabled: false, savedModels: [saved("m4", "HiddenB", "hb")] },
      emptyBuiltin: { enabled: true, savedModels: [] },
      "custom-1": { enabled: true, label: "自建服务", savedModels: [saved("m5", "DeepSeek", "deepseek-v3")] },
      "custom-2": { enabled: false, savedModels: [saved("m6", "HiddenC", "hc")] },
      "custom-3": { savedModels: [saved("m7", "默认自定义", "custom-m7")] },
      "custom-4": { enabled: true, savedModels: [] },
    }
  }

  it("无可用模型时展示配置引导按钮并跳转设置；支持 disabled 与空回调", () => {
    mocks.wikiState.providerConfigs = {
      openai: { enabled: false, savedModels: [saved("x", "X", "x")] },
      "custom-off": { enabled: false },
    }

    const { rerender } = render(<ChatModelSelector value="" onChange={vi.fn()} />)
    const cta = screen.getByTestId("chat-configure-model-cta")
    fireEvent.click(cta)
    expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith("llm")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")

    mocks.wikiState.setActiveSettingsCategory = undefined
    mocks.wikiState.setActiveView = undefined
    rerender(<ChatModelSelector value="" onChange={vi.fn()} disabled />)
    expect((screen.getByTestId("chat-configure-model-cta") as HTMLButtonElement).disabled).toBe(true)
  })

  it("分组构建、精确/纯模型名/未命中/空白值显示、鼠标选择、悬停与遮罩关闭", async () => {
    mocks.wikiState.providerConfigs = makeProviderConfigs()
    const onChange = vi.fn()

    // 1. providerId/modelId 精确命中
    const { rerender } = render(<ChatModelSelector value="openai/gpt-4o" onChange={onChange} />)
    expect(screen.getByRole("button").textContent).toContain("GPT-4o")

    // 2. 纯模型名回退命中
    rerender(<ChatModelSelector value="claude-4" onChange={onChange} />)
    expect(screen.getByRole("button").textContent).toContain("Claude 4")

    // 3. provider 命中但 model 未命中 / provider 未命中 / 纯字符串未命中 → 回显原值
    rerender(<ChatModelSelector value="openai/missing" onChange={onChange} />)
    expect(screen.getByRole("button").textContent).toContain("openai/missing")
    rerender(<ChatModelSelector value="unknown/gpt-4o" onChange={onChange} />)
    expect(screen.getByRole("button").textContent).toContain("unknown/gpt-4o")
    rerender(<ChatModelSelector value="bare-unknown" onChange={onChange} />)
    expect(screen.getByRole("button").textContent).toContain("bare-unknown")

    // 4. 空白值显示默认提示；disabled 阻止展开
    rerender(<ChatModelSelector value="   " onChange={onChange} disabled />)
    const triggerDisabled = screen.getByRole("button") as HTMLButtonElement
    expect(triggerDisabled.disabled).toBe(true)
    fireEvent.click(triggerDisabled)
    fireEvent.keyDown(triggerDisabled, { key: "ArrowDown" })
    expect(screen.queryByRole("listbox")).toBeNull()

    // 5. 正常展开并校验全部 5 个分组、悬停与点击选择
    rerender(<ChatModelSelector value="openai/gpt-4o" onChange={onChange} />)
    fireEvent.click(screen.getByRole("button"))
    const listbox = await screen.findByRole("listbox")
    expect(listbox).toBeInTheDocument()
    expect(screen.getByText("OpenAI Preset")).toBeInTheDocument()
    expect(screen.getByText("Config Label")).toBeInTheDocument()
    expect(screen.getByText("barekey")).toBeInTheDocument()
    expect(screen.getByText("自建服务")).toBeInTheDocument()
    expect(screen.queryByText("HiddenB")).toBeNull()
    expect(screen.queryByText("HiddenC")).toBeNull()

    const deepseekOpt = screen.getByText("DeepSeek").closest("button") as HTMLButtonElement
    fireEvent.mouseEnter(deepseekOpt)
    fireEvent.click(deepseekOpt)
    expect(onChange).toHaveBeenCalledWith("custom-1/deepseek-v3")
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())

    // 点击遮罩关闭
    fireEvent.click(screen.getByRole("button"))
    await screen.findByRole("listbox")
    fireEvent.click(document.querySelector(".fixed.inset-0.z-40") as HTMLElement)
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())
  })

  it("全键盘交互（触发器 ArrowDown/ArrowUp、下拉 ArrowDown/ArrowUp/Home/End/Enter/Space/Escape/其他键）与上下定位/resize/空 rect", async () => {
    mocks.wikiState.providerConfigs = makeProviderConfigs()
    const onChange = vi.fn()
    const scrollIntoViewSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewSpy

    render(<ChatModelSelector value="claude-4" onChange={onChange} />)
    const trigger = screen.getByRole("button")

    // 非箭头键不展开，ArrowUp 展开
    fireEvent.keyDown(trigger, { key: "a" })
    expect(screen.queryByRole("listbox")).toBeNull()
    fireEvent.keyDown(trigger, { key: "ArrowUp" })
    await screen.findByRole("listbox")
    expect(scrollIntoViewSpy).toHaveBeenCalled()

    // Home -> 0, ArrowUp 环绕到最后一项, End -> 最后一项, ArrowDown 环绕回 0, 未识别键忽略, Space 选中
    fireEvent.keyDown(window, { key: "Home" })
    fireEvent.keyDown(window, { key: "ArrowUp" })
    fireEvent.keyDown(window, { key: "End" })
    fireEvent.keyDown(window, { key: "ArrowDown" })
    fireEvent.keyDown(window, { key: "x" })
    fireEvent.keyDown(window, { key: " " })
    expect(onChange).toHaveBeenCalledWith("openai/gpt-4o")
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())

    // 触发器 ArrowDown 展开 + ArrowDown + Enter 选中第 2 项
    fireEvent.keyDown(trigger, { key: "ArrowDown" })
    await screen.findByRole("listbox")
    fireEvent.keyDown(window, { key: "Home" })
    fireEvent.keyDown(window, { key: "ArrowDown" })
    fireEvent.keyDown(window, { key: "Enter" })
    expect(onChange).toHaveBeenCalledWith("nolabel/claude-4")
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())

    // Escape 关闭并返回焦点
    fireEvent.click(trigger)
    await screen.findByRole("listbox")
    fireEvent.keyDown(window, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())
    expect(document.activeElement).toBe(trigger)

    // 定位：上方空间更大 → bottom；window resize 切到下方 → top
    const rectSpy = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      top: 900,
      bottom: 932,
      left: 20,
      right: 220,
      width: 200,
      height: 32,
      x: 20,
      y: 900,
      toJSON: () => ({}),
    } as DOMRect)
    fireEvent.click(trigger)
    const panel = await screen.findByRole("listbox")
    expect(panel.style.bottom).not.toBe("")

    rectSpy.mockReturnValue({
      top: 10,
      bottom: 42,
      left: 20,
      right: 220,
      width: 200,
      height: 32,
      x: 20,
      y: 10,
      toJSON: () => ({}),
    } as DOMRect)
    fireEvent(window, new Event("resize"))
    await waitFor(() => expect(panel.style.top).toBe("48px"))

    // getBoundingClientRect 返回 null 时 updatePosition 提前返回
    fireEvent.click(document.querySelector(".fixed.inset-0.z-40") as HTMLElement)
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())
    rectSpy.mockReturnValue(null as unknown as DOMRect)
    fireEvent.click(trigger)
    expect(screen.queryByRole("listbox")).toBeNull()
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 3. runChatEditMode
// ══════════════════════════════════════════════════════════════════════════════

describe("runChatEditMode coverage", () => {
  const LLM_CONFIG: LlmConfig = {
    provider: "custom",
    model: "deepseek-v3",
    customEndpoint: "https://api.deepseek.com",
    ollamaUrl: "",
    maxContextSize: 120000,
    apiKey: "key",
    apiMode: "chat_completions",
  }

  function makeCtx(overrides: Partial<ChatEditModeContext> = {}) {
    const finalizeStream = vi.fn()
    const appendStreamToken = vi.fn()
    const abortControllersRef = { current: {} as Record<string, AbortController> }
    const activeStreamSessionsRef = { current: { "conv-1": 7 } as Record<string, number> }
    const ctx: ChatEditModeContext = {
      text: "润色第3章",
      capturedConvId: "conv-1",
      sessionId: 7,
      pp: "D:/novel",
      selectedFile: "D:/novel/第3章.md",
      effectiveChatLlmConfig: LLM_CONFIG,
      finalizeStream,
      appendStreamToken,
      abortControllersRef,
      activeStreamSessionsRef,
      streamSessionGuardRef: {
        current: {
          start: vi.fn(),
          isActive: () => true,
          runIfActive: (_conv: string, _sid: number, cb: () => void) => cb(),
          finish: vi.fn((_conv: string, _sid: number, cb?: () => void) => cb?.()),
          stop: vi.fn(),
        },
      },
      ...overrides,
    }
    return {
      ctx,
      finalizeStream,
      appendStreamToken,
      abortControllersRef: ctx.abortControllersRef,
      activeStreamSessionsRef: ctx.activeStreamSessionsRef,
    }
  }

  it("覆盖单章成功（BOM+frontmatter 剥离、空文件名 stem 回退）、多章成功、failover 与 readFile 降级", async () => {
    // 1. 单章成功：带 BOM 与 frontmatter，且文件名为 "   .md" 使 getFileStem().trim() 为空走第3章回退
    mocks.readSelectedChapterNumberForFile.mockResolvedValueOnce(undefined)
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/   .md")
    mocks.readFile.mockRejectedValueOnce(new Error("enoent"))
    mocks.normalizeChapterEditFile.mockReturnValueOnce({
      ok: true,
      content: "\uFEFF---\ntitle: 第3章\n---\n\n\n改写后的正文",
    })
    mocks.streamChatWithFailover.mockImplementationOnce(async (_cfg, _msgs, handlers) => {
      handlers.onStatus?.("切换备用通道")
      handlers.onToken("改写后的正文")
      handlers.onDone()
    })

    const single = makeCtx({
      effectiveChatLlmConfig: { ...LLM_CONFIG, claudeCliFailoverEnabled: true },
    })
    await runChatEditMode(single.ctx)

    expect(mocks.resolveChatEditTarget).toHaveBeenCalledWith({
      userRequest: "润色第3章",
      selectedChapterNumber: null,
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      "ChatEditMode",
      "read chapter before edit failed, degrading to empty",
      expect.objectContaining({ error: "enoent" }),
    )
    expect(mocks.info).toHaveBeenCalledWith("ChatEditMode", "切换备用通道")
    expect(mocks.writeDraft).toHaveBeenCalledWith("D:/novel", "第3章", "改写后的正文", {
      sourceConversationId: "conv-1",
    })
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("D:/novel/   .md")
    expect(single.finalizeStream).toHaveBeenCalledWith(
      expect.stringContaining("已完成第3章修改并存入待审草稿箱"),
      [],
      "conv-1",
    )

    // 2. 多章成功（无 frontmatter 原文保留）
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "multi", chapterNumbers: [3, 4] } })
    mocks.findChapterFileByNumber.mockImplementation(async (_pp: string, n: number) => `D:/novel/ch-${n}.md`)
    mocks.readFile.mockResolvedValue("原文")
    mocks.streamChat.mockImplementationOnce(async (_cfg, _msgs, handlers) => {
      handlers.onToken("多章内容")
      handlers.onDone()
    })
    mocks.validateStructuredChapterEditResult.mockReturnValueOnce({
      ok: true,
      files: [
        { chapterNumber: 3, content: "三章新文" },
        { chapterNumber: 4, content: "四章新文" },
      ],
    })
    mocks.normalizeChapterEditFile.mockImplementation((input: { content: string }) => ({
      ok: true,
      content: input.content,
    }))
    const multi = makeCtx()
    await runChatEditMode(multi.ctx)
    expect(mocks.writeDraft).toHaveBeenCalledWith("D:/novel", "ch-3", "三章新文", { sourceConversationId: "conv-1" })
    expect(mocks.writeDraft).toHaveBeenCalledWith("D:/novel", "ch-4", "四章新文", { sourceConversationId: "conv-1" })
    expect(multi.finalizeStream).toHaveBeenCalledWith(
      expect.stringContaining("已完成 2 个章节的批量修改并存入待审草稿箱"),
      [],
      "conv-1",
    )
  })

  it("覆盖所有业务失败路径：目标失败、章节缺失、流错误、结构校验失败、缺少单章、归一化失败、空正文、栅栏、路径变更、非迁移异常", async () => {
    // 1. 目标解析失败
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: false, message: "未指定章节" })
    const c1 = makeCtx()
    await runChatEditMode(c1.ctx)
    expect(c1.finalizeStream).toHaveBeenCalledWith("未指定章节", [], "conv-1")

    // 2. 章节缺失
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "multi", chapterNumbers: [3, 4] } })
    mocks.findChapterFileByNumber
      .mockResolvedValueOnce("D:/novel/ch3.md")
      .mockResolvedValueOnce(null)
    mocks.readFile.mockResolvedValue("原文")
    const c2 = makeCtx()
    await runChatEditMode(c2.ctx)
    expect(c2.finalizeStream).toHaveBeenCalledWith("未找到以下章节，暂时无法执行修改：第4章", [], "conv-1")

    // 3. 流式错误
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => h.onError(new Error("net err")))
    const c3 = makeCtx()
    await runChatEditMode(c3.ctx)
    expect(c3.finalizeStream).toHaveBeenCalledWith("修改失败：Error: net err", [], "conv-1")

    // 4. 多章结构化校验失败
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "multi", chapterNumbers: [3, 4] } })
    mocks.findChapterFileByNumber.mockResolvedValue("D:/novel/ch.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.validateStructuredChapterEditResult.mockReturnValueOnce({ ok: false, message: "缺少第4章" })
    const c4 = makeCtx()
    await runChatEditMode(c4.ctx)
    expect(c4.finalizeStream).toHaveBeenCalledWith("缺少第4章", [], "conv-1")

    // 5. 多章缺少结果
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "multi", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.validateStructuredChapterEditResult.mockReturnValueOnce({ ok: true, files: [] })
    const c5 = makeCtx()
    await runChatEditMode(c5.ctx)
    expect(c5.finalizeStream).toHaveBeenCalledWith("第3章缺少修改结果，已停止写回。", [], "conv-1")

    // 6. 归一化失败
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: false, message: "格式非法" })
    const c6 = makeCtx()
    await runChatEditMode(c6.ctx)
    expect(c6.finalizeStream).toHaveBeenCalledWith("格式非法", [], "conv-1")

    // 7. 剥离 frontmatter 后正文为空
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: true, content: "---\ntitle: t\n---\n   \n" })
    const c7 = makeCtx()
    await runChatEditMode(c7.ctx)
    expect(c7.finalizeStream).toHaveBeenCalledWith("第3章修改结果正文为空，已停止生成草稿。", [], "conv-1")

    // 8. 写入协调器栅栏拒绝 (fenced)
    const fencedPath = "D:/novel/wiki/chapters/fenced.md"
    const begin = getChapterWriteCoordinator().beginAdoption(fencedPath, {})
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce(fencedPath)
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: true, content: "有效正文" })
    const c8 = makeCtx()
    await runChatEditMode(c8.ctx)
    expect(c8.finalizeStream).toHaveBeenCalledWith(expect.stringContaining("正在被保存或采纳"), [], "conv-1")
    if (begin.ok && begin.lease) {
      getChapterWriteCoordinator().releaseAdoption(begin.lease)
    }

    // 9. writeDraft 抛出 ChapterAdoptionUnavailableError("relocated")
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: true, content: "有效正文" })
    mocks.writeDraft.mockRejectedValueOnce(new ChapterAdoptionUnavailableError("relocated"))
    const c9 = makeCtx()
    await runChatEditMode(c9.ctx)
    expect(c9.finalizeStream).toHaveBeenCalledWith(
      "第3章路径已发生变更，已停止生成修改草稿，请刷新后重试。",
      [],
      "conv-1",
    )

    // 10. writeDraft 抛出非 relocated 错误 → 外层 catch 上报修改失败
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: true, content: "有效正文" })
    mocks.writeDraft.mockRejectedValueOnce(new Error("io crash"))
    const c10 = makeCtx()
    await runChatEditMode(c10.ctx)
    expect(c10.finalizeStream).toHaveBeenCalledWith("修改失败：io crash", [], "conv-1")
  })

  it("覆盖全部中止与失活检查点（含非 abort 失活触发 finally「已停止生成。」与跨会话 ref 隔离）", async () => {
    // A. 未 abort 但 streamSessionGuard.isActive() 返回 false → 命中入口早退 + finally "已停止生成。" + 不同 sessionId 不误删
    const inactive = makeCtx({
      activeStreamSessionsRef: { current: { "conv-1": 99 } },
      streamSessionGuardRef: {
        current: {
          start: vi.fn(),
          isActive: () => false,
          runIfActive: vi.fn(),
          finish: vi.fn((_c: string, _s: number, cb?: () => void) => cb?.()),
          stop: vi.fn(),
        },
      },
    })
    await runChatEditMode(inactive.ctx)
    expect(inactive.finalizeStream).toHaveBeenCalledWith("已停止生成。", [], "conv-1")
    expect(inactive.activeStreamSessionsRef.current["conv-1"]).toBe(99)

    // B. readSelectedChapterNumberForFile 期间 abort
    const ctrlB = new AbortController()
    mocks.readSelectedChapterNumberForFile.mockImplementationOnce(async () => {
      ctrlB.abort()
      return 3
    })
    const b = makeCtx({ controller: ctrlB })
    await runChatEditMode(b.ctx)
    expect(mocks.resolveChatEditTarget).not.toHaveBeenCalled()

    // C. 加载 chapterPayloads 期间 abort
    const ctrlC = new AbortController()
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockImplementationOnce(async () => {
      ctrlC.abort()
      return "D:/novel/ch3.md"
    })
    mocks.readFile.mockResolvedValueOnce("原文")
    const c = makeCtx({ controller: ctrlC })
    await runChatEditMode(c.ctx)
    expect(mocks.streamChat).not.toHaveBeenCalled()

    // D. 流式阶段 abort（测试 onStatus/onToken 忽略）
    const ctrlD = new AbortController()
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.readFile.mockResolvedValueOnce("原文")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => {
      ctrlD.abort()
      h.onStatus?.("ignored")
      h.onToken("ignored")
      h.onDone()
    })
    const d = makeCtx({ controller: ctrlD })
    await runChatEditMode(d.ctx)
    expect(d.appendStreamToken).not.toHaveBeenCalled()

    // E. 归一化阶段 abort（命中 admitMutation 前的 isStillActive 早退）
    const ctrlE = new AbortController()
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.readFile.mockResolvedValueOnce("原文")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockImplementationOnce(() => {
      ctrlE.abort()
      return { ok: true, content: "有效" }
    })
    const e = makeCtx({ controller: ctrlE })
    await runChatEditMode(e.ctx)
    expect(mocks.writeDraft).not.toHaveBeenCalled()

    // F. writeDraft 执行时 abort（命中循环内写后 isStillActive 早退与第 2 章循环头早退）
    const ctrlF = new AbortController()
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "multi", chapterNumbers: [3, 4] } })
    mocks.findChapterFileByNumber.mockImplementation(async (_pp: string, n: number) => `D:/novel/ch${n}.md`)
    mocks.readFile.mockResolvedValue("原文")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.validateStructuredChapterEditResult.mockReturnValueOnce({
      ok: true,
      files: [
        { chapterNumber: 3, content: "A" },
        { chapterNumber: 4, content: "B" },
      ],
    })
    mocks.normalizeChapterEditFile.mockImplementation((input: { content: string }) => ({ ok: true, content: input.content }))
    mocks.writeDraft.mockImplementationOnce(async () => {
      ctrlF.abort()
      return { id: "d", chapterName: "ch3", content: "A", createdAt: 1, status: "draft" }
    })
    const f = makeCtx({ controller: ctrlF })
    await runChatEditMode(f.ctx)
    expect(mocks.refreshProjectState).not.toHaveBeenCalled()

    // G. refreshProjectState 期间 abort + 已在 abortControllersRef 存在其他控制器时不误删
    const ctrlG = new AbortController()
    const otherCtrl = new AbortController()
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.readFile.mockResolvedValueOnce("原文")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, h) => { h.onToken("x"); h.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: true, content: "有效" })
    mocks.writeDraft.mockResolvedValueOnce({ id: "d", chapterName: "ch3", content: "有效", createdAt: 1, status: "draft" })
    const g = makeCtx({ controller: ctrlG })
    mocks.refreshProjectState.mockImplementationOnce(async () => {
      ctrlG.abort()
      g.abortControllersRef.current["conv-1"] = otherCtrl
    })
    await runChatEditMode(g.ctx)
    expect(g.abortControllersRef.current["conv-1"]).toBe(otherCtrl)
    expect(g.finalizeStream).not.toHaveBeenCalled()

    // H. 已中止后再抛异常：outer catch 忽略 finishWithMessage
    const ctrlH = new AbortController()
    mocks.readSelectedChapterNumberForFile.mockImplementationOnce(async () => {
      ctrlH.abort()
      throw new Error("aborted err")
    })
    const h = makeCtx({ controller: ctrlH })
    await runChatEditMode(h.ctx)
    expect(h.finalizeStream).not.toHaveBeenCalled()

    // I. 协调器回调执行瞬间失活（命中 admitMutation 回调内部 isStillActive）
    mocks.writeDraft.mockClear()
    const ctrlI = new AbortController()
    const coord = getChapterWriteCoordinator()
    const admitSpy = vi.spyOn(coord, "admitMutation").mockImplementationOnce((_intent, paths, run) => {
      ctrlI.abort()
      const result = run()
      return {
        kind: "admitted",
        paths: [...paths],
        result,
        barrier: result.then(() => undefined, () => undefined),
        isCurrent: () => true,
      }
    })
    mocks.resolveChatEditTarget.mockReturnValueOnce({ ok: true, target: { mode: "single", chapterNumbers: [3] } })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("D:/novel/ch3.md")
    mocks.readFile.mockResolvedValueOnce("原文")
    mocks.streamChat.mockImplementationOnce(async (_c, _m, handlers) => { handlers.onToken("x"); handlers.onDone() })
    mocks.normalizeChapterEditFile.mockReturnValueOnce({ ok: true, content: "有效" })
    const iCtx = makeCtx({ controller: ctrlI })
    await runChatEditMode(iCtx.ctx)
    expect(mocks.writeDraft).not.toHaveBeenCalled()
    admitSpy.mockRestore()

    // J. streamSessionGuardRef.finish 未触发回调时，外层 finally 仍按 sessionId 清理 activeStreamSessionsRef
    const jCtx = makeCtx({
      streamSessionGuardRef: {
        current: {
          start: vi.fn(),
          isActive: () => false,
          runIfActive: vi.fn(),
          finish: vi.fn(),
          stop: vi.fn(),
        },
      },
    })
    await runChatEditMode(jCtx.ctx)
    expect(jCtx.activeStreamSessionsRef.current["conv-1"]).toBeUndefined()
  })
})
