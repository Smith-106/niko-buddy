// @vitest-environment jsdom
import { StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, render, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import { editorViewCtx } from "@milkdown/kit/core"
import type { Editor } from "@milkdown/kit/core"
import { listenerCtx } from "@milkdown/kit/plugin/listener"
import { MilkdownWysiwygEditor } from "./milkdown-wysiwyg-editor"
import { clearAllEditorUnsaved, hasRegisteredUnsavedEdits } from "@/components/layout/use-unsaved-close-guard"

const captured = vi.hoisted(() => ({
  editor: null as Editor | null,
}))

vi.mock("@milkdown/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@milkdown/react")>()
  return {
    ...actual,
    useEditor: (factory: Parameters<typeof actual.useEditor>[0], deps?: Parameters<typeof actual.useEditor>[1]) => {
      const handle = actual.useEditor(factory, deps)
      const current = handle.get()
      if (current) captured.editor = current
      return handle
    },
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  captured.editor = null
  setupDomGlobals()
  clearAllEditorUnsaved()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  clearAllEditorUnsaved()
})

function insertTextIntoMilkdown(editor: Editor, text: string): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const endPos = Math.max(1, view.state.doc.content.size - 1)
    view.dispatch(view.state.tr.insertText(text, endPos))
  })
}

describe("MilkdownWysiwygEditor (REV2-017)", () => {
  it("编辑后在 200ms 防抖窗口内卸载时，同步刷出最新 markdown 且不重复回调", async () => {
    let dirtyDuringSave = false
    const onSave = vi.fn((_markdown: string) => {
      dirtyDuringSave = hasRegisteredUnsavedEdits()
    })
    const view = render(<MilkdownWysiwygEditor content={"第一段内容"} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    // 模拟用户键入尾部内容（@milkdown/plugin-listener 的 200ms 防抖尚未触发）
    act(() => {
      insertTextIntoMilkdown(captured.editor!, "——尾部补充")
    })
    expect(onSave).not.toHaveBeenCalled()

    // 在 <200ms 内立即卸载（如点击「完成」或切换文件）
    view.unmount()

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]?.[0]).toContain("第一段内容——尾部补充")
    expect(dirtyDuringSave).toBe(true)

    // 等待超过 200ms，确认防抖被取消且不会重复调用 onSave
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("失焦（blur）时立即刷出未落盘尾部编辑，且后续防抖与卸载不重复触发 onSave", async () => {
    const onSave = vi.fn()
    const view = render(<MilkdownWysiwygEditor content={"原始正文"} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    act(() => {
      insertTextIntoMilkdown(captured.editor!, "·已失焦编辑")
    })
    expect(onSave).not.toHaveBeenCalled()

    // 触发 Milkdown listener 注册的 blur 回调
    act(() => {
      captured.editor!.action((ctx) => {
        const { listeners } = ctx.get(listenerCtx)
        for (const fn of listeners.blur) fn(ctx)
      })
    })

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]?.[0]).toContain("原始正文·已失焦编辑")
    expect(hasRegisteredUnsavedEdits()).toBe(true)

    // 等待 200ms 防抖窗口结束后再卸载，确认去重不会重复调用
    await new Promise((resolve) => setTimeout(resolve, 260))
    view.unmount()
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(hasRegisteredUnsavedEdits()).toBe(false)
  })

  it("StrictMode 挂载且无任何用户编辑时直接卸载，不误触发 onSave 或 markDirty", async () => {
    const onSave = vi.fn()
    const view = render(
      <StrictMode>
        <MilkdownWysiwygEditor content={"# 标题\n\n未修改正文"} onSave={onSave} />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    view.unmount()
    expect(onSave).not.toHaveBeenCalled()
    expect(hasRegisteredUnsavedEdits()).toBe(false)
  })

  it("外部 content 变更通过 replaceAll 同步后立即卸载，不回声触发 onSave", async () => {
    const onSave = vi.fn()
    const view = render(<MilkdownWysiwygEditor content={"版本一"} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    view.rerender(<MilkdownWysiwygEditor content={"版本二外部同步"} onSave={onSave} />)
    await act(async () => {
      await Promise.resolve()
    })

    view.unmount()
    expect(onSave).not.toHaveBeenCalled()
  })
})
