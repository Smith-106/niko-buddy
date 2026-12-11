// @vitest-environment jsdom
/**
 * wiki-editor-inline-hints.spec.tsx — DISC-012 回归测试：
 * 验证切换章节文件或切换项目时，上一章的 dismissedIds、notes 与 popoverOpen 状态绝不会泄漏到下一章
 * （同时覆盖组件直传 filePath 纵深重置，以及 WikiEditor 沉浸式 WritingTextarea 与标准编辑态的 key 隔离）。
 */
import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { WikiEditorInlineHints } from "./wiki-editor-inline-hints"
import { WikiEditor } from "./wiki-editor"

const mocks = vi.hoisted(() => {
  const storeState: {
    project: { id: string; name: string; path: string } | null
    selectedFile: string | null
    focusMode: boolean
    dataVersion: number
  } = {
    project: { id: "p1", name: "测试书", path: "/book" },
    selectedFile: "/book/wiki/chapters/ch-01.md",
    focusMode: false,
    dataVersion: 0,
  }
  const editor = {
    make: vi.fn(() => editor),
    config: vi.fn(() => editor),
    use: vi.fn(() => editor),
    action: vi.fn(),
  }
  return { storeState, editor }
})

vi.mock("@milkdown/core", () => ({
  Editor: mocks.editor,
  rootCtx: "rootCtx",
  defaultValueCtx: "defaultValueCtx",
}))
vi.mock("@milkdown/preset-commonmark", () => ({ commonmark: {} }))
vi.mock("@milkdown/preset-gfm", () => ({ gfm: {} }))
vi.mock("@milkdown/plugin-listener", () => ({ listener: {}, listenerCtx: "listenerCtx" }))
vi.mock("@milkdown/plugin-history", () => ({ history: {} }))
vi.mock("@milkdown/utils", () => ({ replaceAll: vi.fn(() => ({})) }))
vi.mock("@/lib/backlinks", () => ({
  loadBacklinksForPage: vi.fn(async () => ({ currentId: "p", outLinks: [], inLinks: [] })),
}))
vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: Object.assign(
    (selector: (s: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
    { getState: () => mocks.storeState },
  ),
}))

// 两章都在第 1 行、相同偏移位置触发完全相同规则 ID（show-tell:zh-tell:1:1:7），用于精确暴露旧跨章泄漏 bug
const CH1_TEXT = "他感到非常愤怒，却什么也没说。\n她心里十分难过。"
const CH2_TEXT = "她感到非常悲伤，转身望向窗外。\n他心里十分紧张。"

beforeEach(() => {
  setupDomGlobals()
  mocks.storeState.project = { id: "p1", name: "测试书", path: "/book" }
  mocks.storeState.selectedFile = "/book/wiki/chapters/ch-01.md"
  mocks.storeState.focusMode = false
  mocks.storeState.dataVersion = 0
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("DISC-012 回归：WikiEditorInlineHints 跨章节/跨项目状态隔离", () => {
  it("直传 filePath 切换章节时，自动清空已忽略提示、已采纳建议笔记与弹出层展开状态", async () => {
    const { rerender } = render(
      <WikiEditorInlineHints
        filePath="/book/wiki/chapters/ch-01.md"
        text={CH1_TEXT}
        showWavyGutter
      />,
    )

    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    expect(screen.getByTestId("inline-hints-popover")).toBeInTheDocument()

    // 在第 1 章：忽略第 1 条（偏移 1..7），采纳第 2 条为笔记
    fireEvent.click(screen.getByTestId("inline-hint-dismiss-show-tell:zh-tell:1:1:7"))
    fireEvent.click(screen.getByTestId("inline-hint-adopt-show-tell:zh-tell:2:17:23"))

    expect(screen.getByTestId("inline-hints-notes-badge")).toBeInTheDocument()
    expect(screen.getByTestId("inline-hints-empty")).toBeInTheDocument()

    // 切换到第 2 章（同组件实例、仅变更 filePath 与 text）：
    // 1) 弹出层应收起；2) 第 1 章笔记角标必须清空；3) 相同行号/偏移的提示不得被上一章 dismissedIds 误杀
    rerender(
      <WikiEditorInlineHints
        filePath="/book/wiki/chapters/ch-02.md"
        text={CH2_TEXT}
        showWavyGutter
      />,
    )

    await waitFor(() => {
      expect(screen.queryByTestId("inline-hints-popover")).not.toBeInTheDocument()
    })
    expect(screen.queryByTestId("inline-hints-notes-badge")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    expect(screen.getByTestId("inline-hint-item-show-tell:zh-tell:1:1:7")).toBeInTheDocument()
    expect(screen.getByTestId("inline-hint-item-show-tell:zh-tell:2:17:23")).toBeInTheDocument()
    expect(screen.queryByTestId("inline-hint-notes-list")).not.toBeInTheDocument()
  })

  it("WikiEditor 沉浸式写作模式（WritingTextarea）切换章节时，提示忽略项与笔记不串章", async () => {
    const { rerender } = render(
      <WikiEditor
        content={`# 第一章\n\n${CH1_TEXT}`}
        onSave={() => {}}
        immersiveWriting
      />,
    )

    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    fireEvent.click(screen.getByTestId("inline-hint-dismiss-show-tell:zh-tell:1:1:7"))
    fireEvent.click(screen.getByTestId("inline-hint-adopt-show-tell:zh-tell:2:17:23"))
    expect(screen.getByTestId("inline-hints-notes-badge")).toBeInTheDocument()

    // 切换到第 2 章
    mocks.storeState.selectedFile = "/book/wiki/chapters/ch-02.md"
    rerender(
      <WikiEditor
        content={`# 第二章\n\n${CH2_TEXT}`}
        onSave={() => {}}
        immersiveWriting
      />,
    )

    expect(screen.queryByTestId("inline-hints-popover")).not.toBeInTheDocument()
    expect(screen.queryByTestId("inline-hints-notes-badge")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    expect(screen.getByTestId("inline-hint-item-show-tell:zh-tell:1:1:7")).toBeInTheDocument()
    expect(screen.getByTestId("inline-hint-item-show-tell:zh-tell:2:17:23")).toBeInTheDocument()
  })

  it("WikiEditor 标准编辑模式（非沉浸式）切换章节或项目时，提示忽略项与笔记不泄漏", async () => {
    const { rerender } = render(
      <WikiEditor
        content={CH1_TEXT}
        onSave={() => {}}
        defaultMode="edit"
      />,
    )

    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    fireEvent.click(screen.getByTestId("inline-hint-dismiss-show-tell:zh-tell:1:1:7"))
    fireEvent.click(screen.getByTestId("inline-hint-adopt-show-tell:zh-tell:2:17:23"))
    expect(screen.getByTestId("inline-hints-notes-badge")).toBeInTheDocument()

    // 切换到第 2 章
    mocks.storeState.selectedFile = "/book/wiki/chapters/ch-02.md"
    rerender(
      <WikiEditor
        content={CH2_TEXT}
        onSave={() => {}}
        defaultMode="edit"
      />,
    )

    expect(screen.queryByTestId("inline-hints-popover")).not.toBeInTheDocument()
    expect(screen.queryByTestId("inline-hints-notes-badge")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    expect(screen.getByTestId("inline-hint-item-show-tell:zh-tell:1:1:7")).toBeInTheDocument()

    // 同相对文件名但切换项目路径时，也通过 projectPath::selectedFile key 完全隔离
    fireEvent.click(screen.getByTestId("inline-hint-dismiss-show-tell:zh-tell:1:1:7"))
    mocks.storeState.project = { id: "p2", name: "第二本书", path: "/book-2" }
    rerender(
      <WikiEditor
        content={CH2_TEXT}
        onSave={() => {}}
        defaultMode="edit"
      />,
    )
    expect(screen.queryByTestId("inline-hints-popover")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    expect(screen.getByTestId("inline-hint-item-show-tell:zh-tell:1:1:7")).toBeInTheDocument()
  })
})
