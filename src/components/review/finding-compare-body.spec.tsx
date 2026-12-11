// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { MonacoDiffEditorProps } from "@/components/novel/monaco-diff-editor"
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

vi.mock("@/components/novel/monaco-diff-editor", async () => {
  lazyState.markLoaded()
  await lazyState.waitReady()
  return {
    MonacoDiffEditor: ({ original, modified, onModifiedChange }: MonacoDiffEditorProps) => (
      <div data-testid="lazy-monaco-editor">
        <span data-testid="lazy-monaco-original">{original}</span>
        <span data-testid="lazy-monaco-modified">{modified}</span>
        <button
          type="button"
          data-testid="lazy-monaco-edit"
          onClick={() => onModifiedChange?.("精修后的新文本")}
        >
          edit
        </button>
      </div>
    ),
  }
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

describe("FindingCompareBody (REV2-038 lazy MonacoDiffEditor)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("does not load monaco-diff-editor chunk while in default prose mode, and shows Suspense fallback until resolved in monaco mode", async () => {
    const onModifiedChange = vi.fn()
    const { rerender } = render(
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
    expect(screen.queryByTestId("lazy-monaco-editor")).not.toBeInTheDocument()
    await waitFor(() => expect(lazyState.loaderCalls).toBe(1))
    expect(screen.getByTestId("finding-diff-monaco-loading")).toBeInTheDocument()

    // 动态模块加载完成后挂载 MonacoDiffEditor 并透传回调
    await act(async () => {
      lazyState.release()
      await Promise.resolve()
    })

    expect(await screen.findByTestId("lazy-monaco-editor")).toBeInTheDocument()
    expect(screen.getByTestId("lazy-monaco-original")).toHaveTextContent("旧段落内容")
    expect(screen.getByTestId("lazy-monaco-modified")).toHaveTextContent("新段落内容")
    fireEvent.click(screen.getByTestId("lazy-monaco-edit"))
    expect(onModifiedChange).toHaveBeenCalledWith("精修后的新文本")
  })
})
