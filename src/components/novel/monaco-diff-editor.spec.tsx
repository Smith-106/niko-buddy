// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { StrictMode } from "react"
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { render } from "@/test-helpers/component-test-utils"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MonacoDiffEditor } from "./monaco-diff-editor"

describe("MonacoDiffEditor (Lightweight Myers DiffEditor)", () => {
  afterEach(() => {
    cleanup()
    document.documentElement.className = ""
    document.documentElement.removeAttribute("data-theme")
  })

  it("SSR renderToStaticMarkup 安全渲染，默认 side-by-side、markdown 与 480px 高度", () => {
    const html = renderToStaticMarkup(
      <MonacoDiffEditor original="原文片段" modified="改写片段" />,
    )
    expect(html).toContain('data-testid="lightweight-diff-editor"')
    expect(html).toContain('data-view-mode="side-by-side"')
    expect(html).toContain('data-language="markdown"')
    expect(html).toContain('data-theme="light"')
    expect(html).toContain("height:480px")
    expect(html).toContain("原文")
    expect(html).toContain("改写")
    expect(html).toContain("片段")
  })

  it("渲染行级差异统计、并排对照与行内字符高亮，并支持长行安全降级", () => {
    const { container } = render(
      <MonacoDiffEditor
        original={"第一行\n原文片段\n仅原文独有\n第四行"}
        modified={"第一行\n改写片段\n第四行\n新增尾行"}
      />,
    )

    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+2")
    expect(screen.getByTestId("diff-stats-removed")).toHaveTextContent("-2")
    expect(container.querySelectorAll('[data-diff-row-type="equal"]')).toHaveLength(2)
    expect(container.querySelectorAll('[data-diff-row-type="replace"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-diff-row-type="delete"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-diff-row-type="insert"]')).toHaveLength(1)

    const delNodes = Array.from(container.querySelectorAll("del")).map((el) => el.textContent)
    const insNodes = Array.from(container.querySelectorAll("ins")).map((el) => el.textContent)
    expect(delNodes).toContain("原文")
    expect(insNodes).toContain("改写")
    expect(delNodes).toContain("仅原文独有")
    expect(insNodes).toContain("新增尾行")

    // 超出 2000 字符的修改行对降级为整行高亮，不阻塞不抛错
    const longBefore = "甲".repeat(1200)
    const longAfter = "乙".repeat(1200)
    cleanup()
    const { container: longContainer } = render(
      <MonacoDiffEditor original={longBefore} modified={longAfter} />,
    )
    expect(longContainer.querySelector("del")?.textContent).toBe(longBefore)
    expect(longContainer.querySelector("ins")?.textContent).toBe(longAfter)
  })

  it("支持 Side-by-Side 与 Unified 视图切换，空输入展示无差异状态", () => {
    render(
      <MonacoDiffEditor
        original={"保留行\n旧句子"}
        modified={"保留行\n新句子"}
      />,
    )

    const root = screen.getByTestId("lightweight-diff-editor")
    expect(root).toHaveAttribute("data-view-mode", "side-by-side")
    expect(screen.getByTestId("diff-view-side-by-side")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("diff-view-unified")).toHaveAttribute("aria-pressed", "false")

    fireEvent.click(screen.getByTestId("diff-view-unified"))
    expect(root).toHaveAttribute("data-view-mode", "unified")
    expect(screen.getByTestId("diff-view-unified")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByText("保留行")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("diff-view-side-by-side"))
    expect(root).toHaveAttribute("data-view-mode", "side-by-side")

    cleanup()
    render(<MonacoDiffEditor original="" modified="" />)
    expect(screen.getByTestId("diff-empty-state")).toBeInTheDocument()
    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+0")
    expect(screen.getByTestId("diff-stats-removed")).toHaveTextContent("-0")
  })

  it("readOnly=false 时支持实时编辑并回调 onModifiedChange，同步刷新统计与受控 prop", () => {
    const onModifiedChange = vi.fn()
    const { rerender } = render(
      <StrictMode>
        <MonacoDiffEditor
          original={"第一行\n第二行"}
          modified={"第一行\n第二行"}
          height={360}
          onModifiedChange={onModifiedChange}
        />
      </StrictMode>,
    )

    const root = screen.getByTestId("lightweight-diff-editor")
    expect(root).toHaveStyle({ height: "360px" })
    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+0")

    const textarea = screen.getByTestId("diff-modified-textarea") as HTMLTextAreaElement
    expect(textarea.value).toBe("第一行\n第二行")

    fireEvent.change(textarea, { target: { value: "第一行\n改写第二行\n第三行" } })
    expect(onModifiedChange).toHaveBeenCalledWith("第一行\n改写第二行\n第三行")
    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+2")
    expect(screen.getByTestId("diff-stats-removed")).toHaveTextContent("-1")

    // 收起与重新展开编辑区
    fireEvent.click(screen.getByTestId("diff-edit-toggle"))
    expect(screen.queryByTestId("diff-modified-textarea")).toBeNull()
    fireEvent.click(screen.getByTestId("diff-edit-toggle"))
    expect(screen.getByTestId("diff-modified-textarea")).toBeInTheDocument()

    // 外部 modified prop 变更时同步 textarea 与差异内容
    rerender(
      <StrictMode>
        <MonacoDiffEditor
          original={"第一行\n第二行"}
          modified={"第一行\n外部同步"}
          height={360}
          onModifiedChange={onModifiedChange}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId("diff-modified-textarea") as HTMLTextAreaElement).value).toBe("第一行\n外部同步")
  })

  it("未传 onModifiedChange 时展开编辑不抛错；readOnly=true 时禁止编辑且不渲染编辑区", () => {
    render(<MonacoDiffEditor original="a" modified="b" />)
    expect(screen.queryByTestId("diff-modified-textarea")).toBeNull()
    fireEvent.click(screen.getByTestId("diff-edit-toggle"))
    const textarea = screen.getByTestId("diff-modified-textarea")
    expect(() => fireEvent.change(textarea, { target: { value: "a" } })).not.toThrow()
    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+0")

    cleanup()
    const onModifiedChange = vi.fn()
    render(
      <MonacoDiffEditor
        original='{"a":1}'
        modified='{"a":2}'
        language="json"
        height={300}
        readOnly
        onModifiedChange={onModifiedChange}
      />,
    )
    const root = screen.getByTestId("lightweight-diff-editor")
    expect(root).toHaveAttribute("data-language", "json")
    expect(root).toHaveAttribute("data-readonly", "true")
    expect(root).toHaveStyle({ height: "300px" })
    expect(screen.queryByTestId("diff-edit-toggle")).toBeNull()
    expect(screen.queryByTestId("diff-modified-textarea")).toBeNull()
    expect(onModifiedChange).not.toHaveBeenCalled()
  })

  it("6-theme parity: maps paper-ink/eye-care to light and dark/deep-blue to dark via MutationObserver", async () => {
    document.documentElement.className = "paper-ink"
    render(<MonacoDiffEditor original="a" modified="b" />)
    const root = screen.getByTestId("lightweight-diff-editor")
    expect(root).toHaveAttribute("data-theme", "light")

    document.documentElement.className = "deep-blue"
    await waitFor(() => {
      expect(root).toHaveAttribute("data-theme", "dark")
    })

    document.documentElement.className = "eye-care"
    await waitFor(() => {
      expect(root).toHaveAttribute("data-theme", "light")
    })

    document.documentElement.className = "dark"
    await waitFor(() => {
      expect(root).toHaveAttribute("data-theme", "dark")
    })
  })

  it("AI-P1-5: caps chapter-wide inline char-diff budget on large chapters (>80 replaced lines) and falls back cleanly to line highlight", () => {
    const lineCount = 110
    const originalLines = Array.from({ length: lineCount }, (_, i) => `第${i + 1}行公共前缀旧句子片段`)
    const modifiedLines = Array.from({ length: lineCount }, (_, i) => `第${i + 1}行公共前缀新句子片段`)

    const { container } = render(
      <MonacoDiffEditor
        original={originalLines.join("\n")}
        modified={modifiedLines.join("\n")}
      />,
    )

    const replaceRows = container.querySelectorAll('[data-diff-row-type="replace"]')
    expect(replaceRows).toHaveLength(lineCount)

    // 前 80 行预算内走字符级 diff（仅差异字被 <del>/<ins> 包裹，而非整行）
    const firstRowDel = replaceRows[0]?.querySelector("del")?.textContent
    expect(firstRowDel).toBe("旧")

    // 超出 80 行全章 inline diff 预算后，优雅降级为整行高亮（不再生成 <del>/<ins> 字符级 diff），不阻塞主线程
    const overBudgetRow = replaceRows[90]
    expect(overBudgetRow?.querySelector("del")).toBeNull()
    expect(overBudgetRow?.querySelector("ins")).toBeNull()
    expect(overBudgetRow?.textContent).toContain(originalLines[90])
    expect(overBudgetRow?.textContent).toContain(modifiedLines[90])
  })
})
