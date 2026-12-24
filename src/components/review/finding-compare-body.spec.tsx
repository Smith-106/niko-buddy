// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { ReviewRewriteEdit } from "@/lib/review-rewrite-plan"
import { FindingCompareBody, type FindingCompareBodyProps } from "./finding-compare-body"

const lazyState = vi.hoisted(() => {
  let loaderCalls = 0
  let resolveLoader: (() => void) | null = null
  const pendingLoader = new Promise<void>((resolve) => {
    resolveLoader = resolve
  })
  return {
    get loaderCalls() {
      return loaderCalls
    },
    markLoaded() {
      loaderCalls += 1
    },
    waitReady() {
      return pendingLoader
    },
    release() {
      resolveLoader?.()
    },
  }
})

vi.mock("@/components/novel/monaco-diff-editor", async (importOriginal) => {
  lazyState.markLoaded()
  await lazyState.waitReady()
  return importOriginal<typeof import("@/components/novel/monaco-diff-editor")>()
})

const SAMPLE_EDITS: readonly ReviewRewriteEdit[] = [
  { id: "e1", originalText: "旧段落内容", replacementText: "新段落内容" },
]

function makeProps(overrides: Partial<FindingCompareBodyProps> = {}): FindingCompareBodyProps {
  return {
    loading: false,
    errorMsg: null,
    edits: SAMPLE_EDITS,
    modifiedText: "新段落内容",
    compareMode: "prose",
    gateErrors: null,
    onCompareModeChange: vi.fn(),
    onModifiedChange: vi.fn(),
    ...overrides,
  }
}

describe("FindingCompareBody (REV2-038 lazy lightweight DiffEditor)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("does not load monaco-diff-editor chunk while in default prose mode, and renders real lightweight diff editor after resolving in monaco mode", async () => {
    const onModifiedChange = vi.fn()
    const { rerender, container } = render(
      <FindingCompareBody {...makeProps({ compareMode: "prose", onModifiedChange })} />,
    )

    // 默认 prose 模式下仅渲染 ProseDiffViewer，即使冲刷微任务也绝不触发 monaco-diff-editor 模块加载
    expect(screen.getByTestId("prose-diff-viewer")).toBeInTheDocument()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(lazyState.loaderCalls).toBe(0)

    // 显式切换到 monaco 模式：触发懒加载并展示 Suspense fallback
    rerender(<FindingCompareBody {...makeProps({ compareMode: "monaco", onModifiedChange })} />)
    expect(screen.getByTestId("finding-diff-monaco-loading")).toBeInTheDocument()
    expect(screen.queryByTestId("lightweight-diff-editor")).not.toBeInTheDocument()
    await waitFor(() => expect(lazyState.loaderCalls).toBe(1))
    expect(screen.getByTestId("finding-diff-monaco-loading")).toBeInTheDocument()

    // 动态模块加载完成后挂载真实轻量 DiffEditor，展示差异高亮并透传编辑回调
    await act(async () => {
      lazyState.release()
      await Promise.resolve()
    })

    const editor = await screen.findByTestId("lightweight-diff-editor", undefined, { timeout: 10000 })
    expect(editor).toBeInTheDocument()
    expect(editor).toHaveAttribute("data-view-mode", "side-by-side")
    expect(editor).toHaveAttribute("data-readonly", "false")
    expect(screen.getByTestId("diff-stats-added")).toHaveTextContent("+1")
    expect(screen.getByTestId("diff-stats-removed")).toHaveTextContent("-1")
    expect(container.querySelector("del")?.textContent).toBe("旧")
    expect(container.querySelector("ins")?.textContent).toBe("新")

    const textarea = screen.getByTestId("diff-modified-textarea")
    fireEvent.change(textarea, { target: { value: "精修后的新文本" } })
    expect(onModifiedChange).toHaveBeenCalledWith("精修后的新文本")
  })
})
