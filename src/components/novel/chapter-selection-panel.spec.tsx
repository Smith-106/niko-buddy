// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, waitFor, setupDomGlobals } from "@/test-helpers/component-test-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { ChapterSelectionPanel } from "./chapter-selection-panel"
import type { RecognizedCharacter } from "@/lib/novel/character"

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Props = Parameters<typeof ChapterSelectionPanel>[0]

const CHAPTERS: Props["chapters"] = [
  { id: "ch-0001", title: "第一章", order: 1, wordCount: 1000, path: "E:/Novel/book/ch-0001.md" },
  { id: "ch-0002", title: "第二章", order: 2, wordCount: 1200, path: "E:/Novel/book/ch-0002.md" },
]

const CHARS: RecognizedCharacter[] = [
  { id: "c1", name: "林烬", aliases: [], appearances: 3, chapterIndices: [0, 1], importanceScore: 90, category: "主角", sourceBook: "长夜书" },
  { id: "c2", name: "苏遥", aliases: [], appearances: 2, chapterIndices: [0], importanceScore: 70, category: "配角", sourceBook: "长夜书" },
]

const mocks = vi.hoisted(() => ({
  pickerProps: null as null | Record<string, unknown>,
  workstationProps: null as null | Record<string, unknown>,
}))

const fsMocks = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
  refreshFileTree: vi.fn<(options: Record<string, unknown>) => Promise<boolean>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    createDirectory: fsMocks.createDirectory,
  }
})

vi.mock("@/lib/project-activation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-activation")>()
  return {
    ...actual,
    refreshAdoptedProjectFileTree: fsMocks.refreshFileTree,
  }
})

vi.mock("./character-selection-panel", () => ({
  CharacterSelectionPanel: (props: Record<string, unknown>) => {
    mocks.pickerProps = props
    return <div data-testid="character-picker">character-picker</div>
  },
}))

vi.mock("./character-workstation-view", () => ({
  CharacterWorkstationView: (props: Record<string, unknown>) => {
    mocks.workstationProps = props
    return <div data-testid="character-workstation">character-workstation</div>
  },
}))

function baseProps(): Props {
  return {
    chapters: CHAPTERS,
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
  }
}

function mount(overrides: Partial<Props> = {}) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const propsRef: { current: Props } = { current: { ...baseProps(), ...overrides } }
  const renderNow = () => {
    act(() => {
      root.render(<ChapterSelectionPanel {...propsRef.current} />)
    })
  }
  renderNow()
  return {
    container,
    root,
    rerender: (o: Partial<Props>) => {
      propsRef.current = { ...baseProps(), ...o }
      renderNow()
    },
    cleanup: () => {
      act(() => root.unmount())
      document.body.removeChild(container)
    },
  }
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(text))
  expect(btn).toBeTruthy()
  return btn as HTMLButtonElement
}

/** 精确匹配文本的按钮（避免「取消」匹配到「取消全选」） */
function findExactButton(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === text)
  expect(btn).toBeTruthy()
  return btn as HTMLButtonElement
}

/** 按 aria-label 精确匹配按钮（用于无文本子节点的图标按钮） */
function findByAriaLabel(container: HTMLElement, label: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button[aria-label]")).find(
    (b) => b.getAttribute("aria-label") === label,
  )
  expect(btn).toBeTruthy()
  return btn as HTMLButtonElement
}

function clickAnalyze(container: HTMLElement): HTMLButtonElement {
  const btn = findButton(container, "开始分析")
  act(() => btn.click())
  return btn
}

describe("ChapterSelectionPanel", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    localStorage.clear()
    mocks.pickerProps = null
    mocks.workstationProps = null
    fsMocks.files.clear()
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const value = fsMocks.files.get(path.replace(/\\/g, "/"))
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return value
    })
    fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      fsMocks.files.set(path.replace(/\\/g, "/"), content)
    })
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.refreshFileTree.mockImplementation(async (options) => {
      const isMounted = options.isMounted as () => boolean
      const getActive = options.getActiveProjectPath as () => string
      const setFileTree = options.setFileTree as ((tree: Array<{ name: string; path: string; is_dir: boolean }>) => void) | undefined
      if (isMounted() && getActive() === (options.targetRoot as string)) {
        setFileTree?.([{ name: "wiki", path: `${options.targetRoot as string}/wiki`, is_dir: true }])
        return true
      }
      return false
    })
    useWikiStore.setState({ project: null, dataVersion: 0, fileTree: [] })
  })

  it("基础渲染：默认全选、统计信息、章节列表、取消按钮", () => {
    const onCancel = vi.fn()
    const onAnalyzingChange = vi.fn()
    const { container, cleanup } = mount({ onCancel, onAnalyzingChange })
    // 初始全选
    expect(container.textContent).toContain("已选择：2")
    expect(container.textContent).toContain("2,200")
    expect(container.textContent).toContain("取消全选")
    expect(container.textContent).toContain("#1")
    expect(container.textContent).toContain("第一章")
    // 挂载时 onAnalyzingChange(false)
    expect(onAnalyzingChange).toHaveBeenCalledWith(false)
    // 取消按钮（底部操作栏，精确匹配避免「取消全选」）
    act(() => findExactButton(container, "取消").click())
    expect(onCancel).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it("点击章节行取消勾选再勾选，selectAll 复位", () => {
    const { container, cleanup } = mount()
    // 直接点击 checkbox：React onChange(noop) + 冒泡到 label onClick 各一次，避免
    // jsdom label 激活行为对后代点击的二次触发
    const firstCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    fireEvent.click(firstCheckbox)
    expect(container.textContent).toContain("已选择：1")
    expect(container.textContent).toContain("全选") // selectAll 复位
    fireEvent.click(firstCheckbox)
    expect(container.textContent).toContain("已选择：2")
    cleanup()
  })

  it("checkbox onChange（noop）经点击触发且不影响行选择", () => {
    const { container, cleanup } = mount()
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    fireEvent.click(checkbox)
    expect(container.textContent).toContain("已选择：1")
    cleanup()
  })

  it("全选/取消全选切换", () => {
    const { container, cleanup } = mount()
    act(() => findButton(container, "取消全选").click())
    expect(container.textContent).toContain("已选择：0")
    expect(container.textContent).toContain("全选")
    act(() => findButton(container, "全选").click())
    expect(container.textContent).toContain("已选择：2")
    cleanup()
  })

  it("快捷选择：前10/50/100章", () => {
    const { container, cleanup } = mount()
    act(() => findButton(container, "前10章").click())
    expect(container.textContent).toContain("已选择：2")
    act(() => findButton(container, "前50章").click())
    expect(container.textContent).toContain("已选择：2")
    act(() => findButton(container, "前100章").click())
    expect(container.textContent).toContain("已选择：2")
    cleanup()
  })

  it("开始分析：onConfirm 收到选中的章节，onAnalyzingChange(true)", () => {
    const onConfirm = vi.fn()
    const onAnalyzingChange = vi.fn()
    const { container, cleanup } = mount({ onConfirm, onAnalyzingChange })
    clickAnalyze(container)
    expect(onConfirm).toHaveBeenCalledWith(["ch-0001", "ch-0002"])
    expect(onAnalyzingChange).toHaveBeenCalledWith(true)
    expect(container.textContent).toContain("分析中...")
    cleanup()
  })

  it("onConfirm 抛错：回到可点击状态并打印错误", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const { container, cleanup } = mount({
      onConfirm: () => {
        throw new Error("confirm-boom")
      },
    })
    const btn = clickAnalyze(container)
    expect(errorSpy).toHaveBeenCalledWith("[开始分析] onConfirm 调用出错:", expect.any(Error))
    expect(btn.textContent).toContain("开始分析（2 章）")
    errorSpy.mockRestore()
    cleanup()
  })

  it("无章节时开始按钮禁用", () => {
    const onConfirm = vi.fn()
    const { container, cleanup } = mount({ chapters: [], onConfirm })
    const btn = findButton(container, "开始分析")
    expect((btn as HTMLButtonElement).disabled).toBe(true)
    expect(container.textContent).toContain("已选择：0")
    // 直接对禁用按钮派发 click：!canConfirm 守卫提前 return，不触发 onConfirm
    fireEvent.click(btn)
    expect(onConfirm).not.toHaveBeenCalled()
    cleanup()
  })

  it("分析中提示条：各识别状态标签", () => {
    for (const [status, label] of [
      ["idle", "准备中"],
      ["llm_scoring", "LLM 评分中"],
      ["llm_recognizing", "AI 识别角色中（可能需要较长时间，请耐心等待）"],
      ["heuristic", "读取章节中"],
    ] as const) {
      const { container, cleanup } = mount({ recognitionStatus: status })
      clickAnalyze(container)
      expect(container.textContent).toContain(label)
      expect(container.textContent).toContain("正在分析中")
      cleanup()
    }
  })

  it("done/error 状态复位 isAnalyzing；再点击显示对应标签", () => {
    const { container, cleanup, rerender } = mount({ recognitionStatus: "heuristic" })
    clickAnalyze(container)
    expect(container.textContent).toContain("读取章节中")
    // done → 复位 isAnalyzing（分析条消失）
    rerender({ recognitionStatus: "done", recognizedCharacters: [] })
    expect(container.textContent).not.toContain("正在分析中")
    clickAnalyze(container)
    expect(container.textContent).toContain("识别完成")
    cleanup()
  })

  it("error 状态点击后显示识别失败", () => {
    const { container, cleanup } = mount({ recognitionStatus: "error" })
    clickAnalyze(container)
    expect(container.textContent).toContain("识别失败")
    cleanup()
  })

  it("分析中提示条的后台运行按钮：触发 onBackground 并隐藏", () => {
    const onBackground = vi.fn()
    const { container, cleanup } = mount({ recognitionStatus: "llm_recognizing", onBackground })
    clickAnalyze(container)
    expect(container.textContent).toContain("AI 识别角色中（可能需要较长时间，请耐心等待）")
    act(() => findButton(container, "后台运行").click())
    expect(onBackground).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain("后台运行")
    cleanup()
  })

  it("无 onBackground 时分析条后台运行不报错", () => {
    const { container, cleanup } = mount({ recognitionStatus: "heuristic" })
    clickAnalyze(container)
    act(() => findButton(container, "后台运行").click())
    expect(container.textContent).not.toContain("后台运行")
    cleanup()
  })

  it("分析中切到 extractionPhase：分析条隐藏、进度区显示", () => {
    const { container, cleanup, rerender } = mount({})
    clickAnalyze(container)
    expect(container.textContent).toContain("正在分析中")
    rerender({ extractionPhase: "deep", extractionProgress: { stageLabel: "6 维分析中", percentage: 30 } })
    expect(container.textContent).not.toContain("正在分析中")
    expect(container.textContent).toContain("深度 6 维提取中")
    cleanup()
  })

  it("提取中（deep）：标题/进度/当前项/后台运行", () => {
    const onBackground = vi.fn()
    const { container, cleanup } = mount({
      extractionPhase: "deep",
      extractionProgress: { stageLabel: "提取中...", percentage: 40, currentItem: "林烬", isCompleted: false },
      onBackground,
    })
    expect(container.textContent).toContain("深度 6 维提取中")
    expect(container.textContent).toContain("正在提取角色特征，请耐心等待")
    expect(container.textContent).toContain("提取中...")
    expect(container.textContent).toContain("林烬")
    const bar = container.querySelector('[style*="width"]') as HTMLElement
    expect(bar.style.width).toBe("40%")
    // 工具栏隐藏
    expect(container.textContent).not.toContain("开始分析")
    // 后台运行
    act(() => findButton(container, "后台运行").click())
    expect(onBackground).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain("后台运行")
    cleanup()
  })

  it("无 onBackground 时进度区后台运行不报错", () => {
    const { container, cleanup } = mount({
      extractionPhase: "deep",
      extractionProgress: { stageLabel: "提取中", isCompleted: false },
    })
    act(() => findButton(container, "后台运行").click())
    expect(container.textContent).not.toContain("后台运行")
    cleanup()
  })

  it("提取中（simple）+ 无 stageLabel 兜底", () => {
    const { container, cleanup } = mount({ extractionPhase: "simple", extractionProgress: {} })
    expect(container.textContent).toContain("简单提取中")
    expect(container.textContent).toContain("准备中...")
    const bar = container.querySelector('[style*="width"]') as HTMLElement
    expect(bar.style.width).toBe("0%")
    cleanup()
  })

  it("提取完成：提示 + 错误信息 + 关闭", () => {
    const onCancel = vi.fn()
    const { container, cleanup } = mount({
      extractionProgress: { isCompleted: true, error: "部分角色失败" },
      onCancel,
    })
    expect(container.textContent).toContain("提取完成")
    expect(container.textContent).toContain("角色特征提取已完成")
    expect(container.textContent).toContain("部分角色失败")
    act(() => findButton(container, "关闭").click())
    expect(onCancel).toHaveBeenCalled()
    cleanup()
  })

  it("提取完成（无错误信息）", () => {
    const { container, cleanup } = mount({ extractionProgress: { isCompleted: true } })
    expect(container.textContent).toContain("提取完成")
    expect(container.textContent).not.toContain("部分角色失败")
    cleanup()
  })

  it("提取错误提示（进行中 + error）", () => {
    const { container, cleanup } = mount({
      extractionPhase: "deep",
      extractionProgress: { error: "boom-error", isCompleted: false },
    })
    expect(container.textContent).toContain("boom-error")
    cleanup()
  })

  it("点击已提取角色时传出当前选中的章节", () => {
    const onLoadExtractedCharacters = vi.fn()
    const { container, cleanup } = mount({
      hasExtractedCharacters: true,
      onLoadExtractedCharacters,
    })
    act(() => findButton(container, "已提取角色").click())
    expect(onLoadExtractedCharacters).toHaveBeenCalledWith(["ch-0001", "ch-0002"])
    cleanup()
  })

  it("hasExtractedCharacters 缺失时不显示已提取角色按钮", () => {
    const { container, cleanup } = mount({})
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent?.includes("已提取角色"))).toBe(false)
    cleanup()
  })

  it("角色选择弹窗：条件满足时透传全部 props 与回调", () => {
    const onToggleCharacter = vi.fn()
    const onSelectAllMain = vi.fn()
    const onClearSelection = vi.fn()
    const onDeepExtract = vi.fn()
    const onSimpleExtract = vi.fn()
    const onCharacterPickerClose = vi.fn()
    const onCancel = vi.fn()
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      selectedCharacterIds: ["c1"],
      onToggleCharacter,
      onSelectAllMain,
      onClearSelection,
      onDeepExtract,
      onSimpleExtract,
      onCharacterPickerClose,
      onCancel,
    })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    expect(mocks.pickerProps).toMatchObject({
      characters: CHARS,
      selectedIds: ["c1"],
      onCancel,
      nonModal: false,
    })
    expect((mocks.pickerProps as Record<string, unknown>).escapeSuppressRef).toBeTruthy()
    const p = mocks.pickerProps as Record<string, (...args: unknown[]) => void>
    // UAT C7-1：onClose 为面板本地包装（隐藏弹窗并通知外部），不再是透传的 onCharacterPickerClose 本身
    expect(typeof p.onClose).toBe("function")
    act(() => p.onToggle("c1"))
    expect(onToggleCharacter).toHaveBeenCalledWith("c1")
    act(() => p.onSelectAllMain())
    expect(onSelectAllMain).toHaveBeenCalledTimes(1)
    act(() => p.onClear())
    expect(onClearSelection).toHaveBeenCalledTimes(1)
    act(() => p.onDeepExtract())
    expect(onDeepExtract).toHaveBeenCalledTimes(1)
    act(() => p.onSimpleExtract())
    expect(onSimpleExtract).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it("UAT C7-1 关闭角色选择弹窗后识别态保留，工作台入口仍在", () => {
    const onCharacterPickerClose = vi.fn()
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
      onCharacterPickerClose,
    })
    // 识别完成：弹窗与工作台入口并存
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    expect(findButton(container, "进入角色工作台")).toBeTruthy()
    // 关闭角色选择弹窗（X / 返回 → onClose）：弹窗隐藏，识别态保留，入口不消失
    const p = mocks.pickerProps as Record<string, (...args: unknown[]) => void>
    act(() => p.onClose())
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    expect(onCharacterPickerClose).toHaveBeenCalledTimes(1)
    expect(findButton(container, "进入角色工作台")).toBeTruthy()
    // 入口仍可打开工作台（草稿可达）
    act(() => findButton(container, "进入角色工作台").click())
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeTruthy()
    cleanup()
  })

  it("UAT C7-1 重新识别开始后弹窗隐藏态复位", () => {
    const { container, cleanup, rerender } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    // 关闭弹窗
    const p = mocks.pickerProps as Record<string, (...args: unknown[]) => void>
    act(() => p.onClose())
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    // 新一轮识别开始（heuristic）：复位 dismissed
    rerender({ recognitionStatus: "heuristic" })
    // 识别完成：弹窗再次自动弹出
    rerender({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    cleanup()
  })

  it("UAT C7-2 工作台打开时弹窗转为非模态并注入 Esc 抑制 ref", () => {
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    expect(mocks.pickerProps).toMatchObject({ nonModal: false })
    act(() => findButton(container, "进入角色工作台").click())
    // 工作台打开：弹窗转非模态（释放焦点陷阱），ref 已传入供 Esc 抑制消费
    expect(mocks.pickerProps).toMatchObject({ nonModal: true })
    expect((mocks.pickerProps as Record<string, unknown>).escapeSuppressRef).toBeTruthy()
    act(() => findByAriaLabel(container, "关闭角色工作台").click())
    expect(mocks.pickerProps).toMatchObject({ nonModal: false })
    cleanup()
  })

  it("角色选择弹窗条件：逐项缺失回调时不显示", () => {
    const done = { recognitionStatus: "done" as const, recognizedCharacters: [CHARS[0]] }
    const { container, cleanup, rerender } = mount(done)
    // recognizedCharacters 为空
    rerender({ recognitionStatus: "done", recognizedCharacters: [] })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    // extractionPhase 存在
    rerender({ ...done, extractionPhase: "deep" })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    // 逐个补齐回调
    rerender({ ...done, onToggleCharacter: vi.fn() })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    rerender({ ...done, onToggleCharacter: vi.fn(), onSelectAllMain: vi.fn() })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    rerender({ ...done, onToggleCharacter: vi.fn(), onSelectAllMain: vi.fn(), onClearSelection: vi.fn() })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    rerender({
      ...done,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
    })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    rerender({
      ...done,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    cleanup()
  })

  it("Escape 键关闭 → onCancel；非 Tab/Escape 键不触发焦点陷阱", () => {
    const onCancel = vi.fn()
    const { cleanup } = mount({ onCancel })
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onCancel).toHaveBeenCalledTimes(1)
    // 其他按键：不关闭、不触发焦点循环
    fireEvent.keyDown(document, { key: "Enter" })
    expect(onCancel).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it("TASK-LE-5 Radix 迁移：role=dialog/aria-modal/aria-labelledby + 打开时 scroll lock", async () => {
    const { container, cleanup } = mount()
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    // DialogTitle（h2）提供可访问名称
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy()
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toContain(
      "选择分析章节",
    )
    // Radix scroll lock：body 标记 data-scroll-locked（替代手写 overflow hidden）
    await waitFor(() => expect(document.body.hasAttribute("data-scroll-locked")).toBe(true))
    cleanup()
  })

  it("Tab 焦点陷阱：shift+Tab 从首元素到末元素，Tab 从末元素回首元素", () => {
    const { container, cleanup } = mount()
    const focusable = Array.from(container.querySelectorAll("button:not([disabled])")) as HTMLElement[]
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    first.focus()
    expect(document.activeElement).toBe(first)
    // shift+Tab：首元素 → 末元素（Radix FocusScope 在容器内拦截 Tab）
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true })
    expect(document.activeElement).toBe(last)
    // Tab：末元素 → 首元素
    fireEvent.keyDown(last, { key: "Tab" })
    expect(document.activeElement).toBe(first)
    // 中间元素 + shift+Tab：不触发循环
    const middle = focusable[2]
    middle.focus()
    fireEvent.keyDown(middle, { key: "Tab", shiftKey: true })
    expect(document.activeElement).toBe(middle)
    cleanup()
  })

  it("Tab 键但焦点不在边界：不阻止默认行为", () => {
    const { container, cleanup } = mount()
    const focusable = Array.from(container.querySelectorAll("button:not([disabled])")) as HTMLElement[]
    const middle = focusable[2]
    middle.focus()
    const keydown = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    middle.dispatchEvent(keydown)
    expect(keydown.defaultPrevented).toBe(false)
    cleanup()
  })

  // === C7 角色工作台集成（chapter-selection-panel 接入 CharacterWorkstationView） ===

  it("C7 入口出现条件：识别完成且有角色时显示「进入角色工作台」，否则不显示", () => {
    const { container, cleanup, rerender } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    const hasEntry = () =>
      Array.from(container.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("进入角色工作台"),
      )
    // 识别完成 + 有角色 → 入口出现
    expect(hasEntry()).toBe(true)
    // 识别未完成 → 消失
    rerender({ recognitionStatus: "heuristic", recognizedCharacters: CHARS })
    expect(hasEntry()).toBe(false)
    // 无角色 → 消失
    rerender({ recognitionStatus: "done", recognizedCharacters: [] })
    expect(hasEntry()).toBe(false)
    cleanup()
  })

  it("C7 打开工作台：以 recognizedCharacters 映射条目渲染兄弟组件", () => {
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeNull()
    act(() => findButton(container, "进入角色工作台").click())
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeTruthy()
    expect(mocks.workstationProps).toMatchObject({
      characters: [
        { id: "c1", name: "林烬", category: "主角", importanceScore: 90, appearances: 3 },
        { id: "c2", name: "苏遥", category: "配角", importanceScore: 70, appearances: 2 },
      ],
    })
    // 关闭工作台 → 卸载
    act(() => findByAriaLabel(container, "关闭角色工作台").click())
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeNull()
    cleanup()
  })

  it("C7 无项目降级为内存态草稿：写入后受控 drafts 回显且绝不读写全局 localStorage", () => {
    localStorage.setItem("niko-buddy.workstationDrafts.v1", JSON.stringify({ c1: "未隔离全局旧值" }))
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(),
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
    })
    act(() => findButton(container, "进入角色工作台").click())
    const ws = mocks.workstationProps as Record<string, unknown>
    expect(ws.drafts).toEqual({})
    expect(ws.onCommitToCharacter).toBeUndefined()

    act(() => (ws.onBasicDraftChange as (id: string, draft: string) => void)("c1", "林烬专属草稿"))
    act(() => findByAriaLabel(container, "关闭角色工作台").click())
    // 重新打开：内存受控 drafts 保持保留，但绝不读取或覆盖全局 localStorage
    act(() => findButton(container, "进入角色工作台").click())
    expect(mocks.workstationProps).toMatchObject({ drafts: { c1: "林烬专属草稿" } })
    expect(localStorage.getItem("niko-buddy.workstationDrafts.v1")).toBe(
      JSON.stringify({ c1: "未隔离全局旧值" }),
    )
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    cleanup()
  })

  it("C7 弹窗原流程不受影响：工作台与角色选择弹窗可并存，点击还原既有流程", () => {
    const onToggleCharacter = vi.fn()
    const onCharacterPickerClose = vi.fn()
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter,
      onSelectAllMain: vi.fn(),
      onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(),
      onSimpleExtract: vi.fn(),
      onCharacterPickerClose,
    })
    // 既有角色选择弹窗照常渲染
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    // 打开工作台后角色弹窗仍在（并存）
    act(() => findButton(container, "进入角色工作台").click())
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    // 关闭工作台恢复，弹窗选择流程照常
    act(() => findByAriaLabel(container, "关闭角色工作台").click())
    const p = mocks.pickerProps as Record<string, (...args: unknown[]) => void>
    act(() => p.onToggle("c1"))
    expect(onToggleCharacter).toHaveBeenCalledWith("c1")
    expect(onCharacterPickerClose).not.toHaveBeenCalled()
    cleanup()
  })

  it("UAT C7-2 工作台为真模态层：role=dialog + aria-modal（修复裸 div 无契约）", () => {
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(), onSelectAllMain: vi.fn(), onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(), onSimpleExtract: vi.fn(),
    })
    act(() => findButton(container, "进入角色工作台").click())
    // 工作台包裹在真 dialog 内且 aria-modal 生效（Radix 嵌套继承 portal 容器）
    const ws = container.querySelector('[data-testid="character-workstation"]')!
    const dialogEl = ws.closest('[role="dialog"]') as HTMLElement | null
    expect(dialogEl).toBeTruthy()
    expect(dialogEl!.getAttribute("aria-modal")).toBe("true")
    cleanup()
  })

  it("UAT C7-2 工作台打开时 Escape 只关工作台，不级联取消任务", () => {
    const onCancel = vi.fn()
    const { container, cleanup } = mount({
      recognitionStatus: "done",
      recognizedCharacters: CHARS,
      onToggleCharacter: vi.fn(), onSelectAllMain: vi.fn(), onClearSelection: vi.fn(),
      onDeepExtract: vi.fn(), onSimpleExtract: vi.fn(), onCancel,
    })
    act(() => findButton(container, "进入角色工作台").click())
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeTruthy()
    // Radix DismissableLayer 在 document 级监听 Escape
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    // 工作台关闭，但外层面板仍打开、onCancel 未被调用
    expect(container.querySelector('[data-testid="character-workstation"]')).toBeNull()
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    expect(onCancel).not.toHaveBeenCalled()
    cleanup()
  })
})


describe("W1 补强：工作台草稿恢复与 Esc 抑制", () => {
  const doneProps = () => ({
    recognitionStatus: "done" as const,
    recognizedCharacters: CHARS,
    onToggleCharacter: vi.fn(),
    onSelectAllMain: vi.fn(),
    onClearSelection: vi.fn(),
    onDeepExtract: vi.fn(),
    onSimpleExtract: vi.fn(),
  })

  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    mocks.pickerProps = null
    mocks.workstationProps = null
  })

  it("工作台按项目持久化、一次性兼容迁移、多项目隔离与写入正典实体并刷新文件树", async () => {
    // 1. 项目 A 首次打开：若旧全局键存在合法 JSON，一次性迁入项目 A 并移除旧键
    localStorage.setItem("niko-buddy.workstationDrafts.v1", JSON.stringify({ c1: "旧全局迁移草稿" }))
    useWikiStore.setState({ project: { id: "p-a", name: "长夜书", path: "E:/Novel/proj-a" } })
    const m1 = mount(doneProps())
    await waitFor(() => expect(fsMocks.files.has("E:/Novel/proj-a/.novel/character-workstation.json")).toBe(true))
    expect(localStorage.getItem("niko-buddy.workstationDrafts.v1")).toBeNull()

    act(() => findButton(m1.container, "进入角色工作台").click())
    expect(mocks.workstationProps).toMatchObject({ drafts: { c1: "旧全局迁移草稿" } })

    // 2. 编辑草稿写透项目 A 私有 JSON
    const ws1 = mocks.workstationProps as Record<string, (...args: unknown[]) => unknown>
    act(() => {
      ws1.onBasicDraftChange("c1", "欲望：点燃熄灭的高塔\n缺陷：过度压抑情绪")
    })
    await waitFor(() => {
      const raw = fsMocks.files.get("E:/Novel/proj-a/.novel/character-workstation.json") ?? ""
      expect(raw).toContain("点燃熄灭的高塔")
    })

    // 3. 显式写入角色设定：落盘 wiki/entities/characters/林烬.md、回写 committedAt、bumpDataVersion 并刷新文件树
    await act(async () => {
      await (ws1.onCommitToCharacter as (c: Record<string, unknown>, d: string) => Promise<void>)(
        { id: "c1", name: "林烬", category: "主角" },
        "欲望：点燃熄灭的高塔\n缺陷：过度压抑情绪",
      )
    })
    expect(fsMocks.files.get("E:/Novel/proj-a/wiki/entities/characters/林烬.md")).toContain("点燃熄灭的高塔")
    expect(useWikiStore.getState().dataVersion).toBe(1)
    expect(fsMocks.refreshFileTree).toHaveBeenCalledTimes(1)
    expect(useWikiStore.getState().fileTree).toHaveLength(1)
    expect((mocks.workstationProps as Record<string, unknown>).commitNotice).toBeTruthy()

    // 切换角色工位清除残留 commitNotice
    act(() => (mocks.workstationProps as Record<string, (...args: unknown[]) => void>).onActiveCharacterChange("c2"))
    expect((mocks.workstationProps as Record<string, unknown>).commitNotice).toBeNull()

    // 4. 提交写盘异常时展示 commitError 而不吞错误
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("entity write rejected"))
    await act(async () => {
      await (
        (mocks.workstationProps as Record<string, unknown>).onCommitToCharacter as (
          c: Record<string, unknown>,
          d: string,
        ) => Promise<void>
      )({ id: "c1", name: "林烬", category: "主角" }, "欲望：继续")
    })
    expect((mocks.workstationProps as Record<string, unknown>).commitError).toContain("entity write rejected")

    // 5. 切到项目 B（非空遗留损坏 JSON）：项目 B 绝对空态隔离，不继承项目 A 草稿
    localStorage.setItem("niko-buddy.workstationDrafts.v1", "{broken json")
    await act(async () => {
      useWikiStore.setState({ project: { id: "p-b", name: "新书", path: "E:/Novel/proj-b" } })
    })
    await waitFor(() => expect(mocks.workstationProps).toMatchObject({ drafts: {} }))
    m1.cleanup()

    // 6. 重载已有 store 的项目 A：直接读取项目 A 私有存储（不走迁移分支）
    useWikiStore.setState({ project: { id: "p-a", name: "长夜书", path: "E:/Novel/proj-a" } })
    const m2 = mount(doneProps())
    act(() => findButton(m2.container, "进入角色工作台").click())
    await waitFor(() =>
      expect(mocks.workstationProps).toMatchObject({
        drafts: { c1: "欲望：点燃熄灭的高塔\n缺陷：过度压抑情绪" },
      }),
    )
    m2.cleanup()
  })

  it("工作台异步竞态与异常防护：切换项目/卸载丢弃过期异步回调，写草稿/迁移失败暴露错误信息", async () => {
    // 0. 迁移写盘失败时暴露 commitError，且不保留损坏状态
    localStorage.setItem("niko-buddy.workstationDrafts.v1", JSON.stringify({ c1: "待迁移草稿" }))
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("migration write failed"))
    useWikiStore.setState({ project: { id: "p-mig-err", name: "迁移失败项目", path: "E:/Novel/proj-mig-err" } })
    const mErr = mount(doneProps())
    act(() => findButton(mErr.container, "进入角色工作台").click())
    await waitFor(() =>
      expect((mocks.workstationProps as Record<string, unknown>).commitError).toContain("migration write failed"),
    )
    mErr.cleanup()
    localStorage.clear()

    // 1. 挂起读取过程中切换项目 -> 旧加载返回时因 cancelled/epoch 不一致直接丢弃
    let resolveSlowRead!: (val: string) => void
    fsMocks.readFile.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveSlowRead = resolve
        }),
    )
    useWikiStore.setState({ project: { id: "p-race-a", name: "竞态A", path: "E:/Novel/proj-race-a" } })
    const mRace = mount(doneProps())
    await waitFor(() => expect(resolveSlowRead).toBeTypeOf("function"))
    await act(async () => {
      useWikiStore.setState({ project: { id: "p-slow", name: "慢盘项目", path: "E:/Novel/proj-slow" } })
    })
    await act(async () => {
      resolveSlowRead(
        JSON.stringify({ version: 1, updatedAt: "2026-12-01T00:00:00.000Z", entries: { c1: { draft: "过期草稿", updatedAt: "" } } }),
      )
      await Promise.resolve()
    })
    act(() => findButton(mRace.container, "进入角色工作台").click())
    expect(mocks.workstationProps).toMatchObject({ drafts: {} })

    let resolvePendingWrite!: () => void
    // 2. 写草稿失败：暴露 commitError
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("draft write failed"))
    const ws = mocks.workstationProps as Record<string, (...args: unknown[]) => unknown>
    act(() => {
      ws.onBasicDraftChange("c1", "草稿写盘失败验证")
    })
    await waitFor(() =>
      expect((mocks.workstationProps as Record<string, unknown>).commitError).toContain("draft write failed"),
    )

    // 3. 挂起提交写入后立即切走项目 -> 旧 epoch 回调不得污染新项目 notice
    fsMocks.writeFileAtomic.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePendingWrite = resolve
        }),
    )
    let pendingCommit!: Promise<void>
    act(() => {
      pendingCommit = (ws.onCommitToCharacter as (c: Record<string, unknown>, d: string) => Promise<void>)(
        { id: "c1", name: "林烬" },
        "欲望：测试竞态",
      )
    })
    await act(async () => {
      useWikiStore.setState({ project: { id: "p-next", name: "下一项目", path: "E:/Novel/proj-next" } })
    })
    await act(async () => {
      resolvePendingWrite()
      await pendingCommit
    })
    expect((mocks.workstationProps as Record<string, unknown>).commitNotice).toBeNull()
    mRace.cleanup()
  })

  it("角色弹窗 Esc 免除后同次派发不级联关闭面板；抑制复位后 Esc 正常取消", async () => {
    const onCancel = vi.fn()
    const { container, cleanup } = mount({ ...doneProps(), onCancel })
    // 角色弹窗打开中
    expect(container.querySelector('[data-testid="character-picker"]')).toBeTruthy()
    // 模拟弹窗因 Esc 免除：置位面板抑制并调度复位
    const p = mocks.pickerProps as Record<string, (...args: unknown[]) => void>
    act(() => p.onEscapedDismiss())
    // 同一次派发中关闭弹窗：弹窗隐藏，面板仍挂载
    act(() => p.onClose())
    expect(container.querySelector('[data-testid="character-picker"]')).toBeNull()
    // 抑制生效：Escape 不级联取消任务
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" })
    })
    expect(onCancel).not.toHaveBeenCalled()
    // 等待抑制复位（setTimeout(0)）
    await new Promise((r) => setTimeout(r, 10))
    // 抑制已复位：Escape 正常取消面板
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" })
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    cleanup()
  })
})
