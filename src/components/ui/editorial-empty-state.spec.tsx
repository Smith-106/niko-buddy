// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Paper Ink Studio 共享空态原语（editorial-empty-state.tsx）单测。
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { EditorialEmptyState } from "./editorial-empty-state"

describe("EditorialEmptyState", () => {
  afterEach(cleanup)

  it("renders sheet surface by default with min-h-full, icon, title, description, actions, hints, and children", () => {
    const onPrimary = vi.fn()
    const onSecondary = vi.fn()

    render(
      <EditorialEmptyState
        testId="empty-root"
        titleTestId="empty-title"
        descriptionTestId="empty-desc"
        className="extra-empty"
        dataAttributes={{ "data-empty-kind": "no-project", "data-view": "chronicle" }}
        icon={<span data-testid="empty-icon">I</span>}
        title="请先打开项目"
        description="打开项目后可查看双轨年表。"
        primaryAction={{
          label: "去技能库挑一个",
          onClick: onPrimary,
          testId: "empty-primary",
          icon: <span data-testid="primary-icon">+</span>,
        }}
        secondaryAction={{
          label: "稍后再说",
          onClick: onSecondary,
          testId: "empty-secondary",
          icon: <span data-testid="secondary-icon">?</span>,
        }}
        hints={[
          { title: "上轨纪元", description: "来自世界蓝图与时代约束。" },
          { title: "下轨剧情", description: "按章追踪核心事件与转折点。" },
        ]}
      >
        <div data-testid="empty-child">自定义补充内容</div>
      </EditorialEmptyState>,
    )

    const root = screen.getByTestId("empty-root")
    expect(root.className).toContain("min-h-full")
    expect(root.className).toContain("extra-empty")
    expect(root.getAttribute("data-empty-kind")).toBe("no-project")
    expect(root.getAttribute("data-view")).toBe("chronicle")

    const inner = root.firstElementChild as HTMLElement
    expect(inner.className).toContain("editorial-paper-sheet")

    expect(screen.getByTestId("empty-icon")).toBeTruthy()
    expect(screen.getByTestId("empty-title").textContent).toBe("请先打开项目")
    expect(screen.getByTestId("empty-desc").textContent).toBe("打开项目后可查看双轨年表。")
    expect(screen.getByTestId("empty-child").textContent).toBe("自定义补充内容")

    const primaryBtn = screen.getByTestId("empty-primary")
    const secondaryBtn = screen.getByTestId("empty-secondary")
    expect(primaryBtn.className).toContain("rounded-full")
    expect(secondaryBtn.className).toContain("rounded-full")
    expect(screen.getByTestId("primary-icon")).toBeTruthy()
    expect(screen.getByTestId("secondary-icon")).toBeTruthy()

    fireEvent.click(primaryBtn)
    fireEvent.click(secondaryBtn)
    expect(onPrimary).toHaveBeenCalledTimes(1)
    expect(onSecondary).toHaveBeenCalledTimes(1)

    expect(screen.getByText("上轨纪元")).toBeTruthy()
    expect(screen.getByText("按章追踪核心事件与转折点。")).toBeTruthy()
    expect(inner.querySelector(".sm\\:grid-cols-2")).toBeTruthy()
  })

  it("omits editorial-paper-sheet in plain surface mode and omits optional blocks when absent", () => {
    const onDisabled = vi.fn()

    render(
      <EditorialEmptyState
        surface="plain"
        dataAttributes={{ "data-testid": "plain-empty", "data-mode": "embedded", "aria-ignored": "skip" }}
        secondaryAction={{ label: "禁用按钮", onClick: onDisabled, testId: "disabled-cta", disabled: true }}
        hints={[]}
      />,
    )

    const root = screen.getByTestId("plain-empty")
    expect(root.className).toContain("min-h-full")
    expect(root.getAttribute("data-mode")).toBe("embedded")
    expect(root.getAttribute("aria-ignored")).toBeNull()

    const inner = root.firstElementChild as HTMLElement
    expect(inner.className).not.toContain("editorial-paper-sheet")
    expect(root.querySelector("h2")).toBeNull()
    expect(root.querySelector("[aria-hidden='true']")).toBeNull()
    expect(inner.querySelector(".sm\\:grid-cols-2")).toBeNull()

    const disabledBtn = screen.getByTestId("disabled-cta") as HTMLButtonElement
    expect(disabledBtn.disabled).toBe(true)
    fireEvent.click(disabledBtn)
    expect(onDisabled).not.toHaveBeenCalled()
  })

  it("renders h2 by default and h1 when titleAs='h1' is specified", () => {
    const { rerender } = render(
      <EditorialEmptyState title="默认二级标题" titleTestId="heading-title" />,
    )
    const defaultHeading = screen.getByTestId("heading-title")
    expect(defaultHeading.tagName).toBe("H2")
    expect(defaultHeading.textContent).toBe("默认二级标题")

    rerender(<EditorialEmptyState title="独立页主标题" titleAs="h1" titleTestId="heading-title" />)
    const h1Heading = screen.getByTestId("heading-title")
    expect(h1Heading.tagName).toBe("H1")
    expect(h1Heading.textContent).toBe("独立页主标题")
  })

  it("guards async primaryAction against rapid double-click and re-enables after Promise settles", async () => {
    let resolveFirst!: () => void
    let callCount = 0
    const onAsyncAction = vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve()
    })

    render(
      <EditorialEmptyState
        title="请先打开项目"
        primaryAction={{
          label: "打开项目",
          onClick: onAsyncAction,
          testId: "async-primary",
          icon: <span data-testid="idle-icon">+</span>,
        }}
      />,
    )

    const btn = screen.getByTestId("async-primary") as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    expect(btn.getAttribute("aria-busy")).toBeNull()
    expect(screen.getByTestId("idle-icon")).toBeTruthy()

    // 同步连续双击（同一 tick 未重渲染前）：第二次应被 inFlightRef 守卫直接拦截
    btn.click()
    btn.click()
    expect(onAsyncAction).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(btn.disabled).toBe(true))
    expect(btn.getAttribute("aria-busy")).toBe("true")
    expect(btn.querySelector(".animate-spin")).toBeTruthy()
    expect(screen.queryByTestId("idle-icon")).toBeNull()

    // Promise 完成后恢复可点击，再次点击可正常触发第二次调用
    resolveFirst()
    await waitFor(() => expect(btn.disabled).toBe(false))
    expect(btn.getAttribute("aria-busy")).toBeNull()
    expect(btn.querySelector(".animate-spin")).toBeNull()
    expect(screen.getByTestId("idle-icon")).toBeTruthy()

    fireEvent.click(btn)
    expect(onAsyncAction).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(btn.disabled).toBe(false))
  })

  it("safely skips setSettling when unmounted before async action settles", async () => {
    let resolvePending!: () => void
    const onPending = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePending = resolve
        }),
    )

    const { unmount } = render(
      <EditorialEmptyState
        title="卸载守卫测试"
        primaryAction={{ label: "异步操作", onClick: onPending, testId: "unmount-async" }}
      />,
    )

    fireEvent.click(screen.getByTestId("unmount-async"))
    expect(onPending).toHaveBeenCalledTimes(1)

    unmount()
    resolvePending()
    await Promise.resolve()
  })
})
