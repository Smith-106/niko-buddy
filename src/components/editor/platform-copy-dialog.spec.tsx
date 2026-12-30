// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock("@/lib/toast", () => ({
  toast: toastMocks,
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children, "data-testid": testId }: { children?: ReactNode; "data-testid"?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    "data-testid": testId,
  }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
    "data-testid"?: string
  }) => (
    <button data-testid={testId} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}))

import { PlatformCopyDialog } from "./platform-copy-dialog"

const CHAPTER_WITH_SENSITIVE = `---
title: 第三章 暗巷
---

<!-- 伏笔：暗巷接头人 -->
[[林渊|少年]]推开**旧木门**，直奔地下赌场，只见巷口血肉横飞。`

describe("PlatformCopyDialog (#173)", () => {
  const originalClipboard = navigator.clipboard
  let writeTextMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    setupDomGlobals()
    toastMocks.success.mockReset()
    toastMocks.error.mockReset()
    writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    })
  })

  afterEach(() => {
    cleanup()
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
  })

  it("剥离注释/Frontmatter/Markdown/wikilink，对 strict 敏感词显示阻断提示并允许显式脱敏副本后复制（绝不改写原正文）", async () => {
    const onCopied = vi.fn()
    const sourceBefore = CHAPTER_WITH_SENSITIVE

    render(
      <PlatformCopyDialog
        open
        onOpenChange={() => {}}
        chapterMarkdown={CHAPTER_WITH_SENSITIVE}
        chapterTitle="第三章 暗巷"
        onCopied={onCopied}
      />,
    )

    const preview = screen.getByTestId("platform-copy-preview")
    expect(preview.textContent).toBe("少年推开旧木门，直奔地下赌场，只见巷口血肉横飞。")
    expect(preview.textContent).not.toContain("<!--")
    expect(preview.textContent).not.toContain("[[")
    expect(preview.textContent).not.toContain("**")
    expect(screen.getByTestId("platform-copy-leak-status")).toHaveAttribute("data-clean", "true")

    expect(screen.getByTestId("platform-copy-strict-blocker")).toBeInTheDocument()
    const submitBtn = screen.getByTestId("platform-copy-submit") as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByTestId("platform-copy-desensitize-all"))

    expect(screen.queryByTestId("platform-copy-strict-blocker")).toBeNull()
    expect(preview.textContent).toBe("少年推开旧木门，直奔地下赌坊，只见巷口惨烈不堪。")
    expect(submitBtn.disabled).toBe(false)

    fireEvent.click(submitBtn)
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith("少年推开旧木门，直奔地下赌坊，只见巷口惨烈不堪。")
    })
    expect(toastMocks.success).toHaveBeenCalledTimes(1)
    expect(onCopied).toHaveBeenCalledWith({
      preset: "fanqie",
      wordCount: "少年推开旧木门，直奔地下赌坊，只见巷口惨烈不堪。".length,
      desensitizedCount: 2,
    })
    expect(CHAPTER_WITH_SENSITIVE).toBe(sourceBefore)
  })

  it("支持单处忽略解锁 strict 阻断、平台预设切换缩进与还原副本", async () => {
    render(
      <PlatformCopyDialog
        open
        onOpenChange={() => {}}
        chapterMarkdown={CHAPTER_WITH_SENSITIVE}
        chapterTitle="第三章 暗巷"
      />,
    )

    const ignoreButtons = screen.getAllByTestId(/^platform-copy-ignore-/)
    fireEvent.click(ignoreButtons[0]!)
    expect(screen.queryByTestId("platform-copy-strict-blocker")).toBeNull()

    const submitBtn = screen.getByTestId("platform-copy-submit") as HTMLButtonElement
    expect(submitBtn.disabled).toBe(false)

    fireEvent.click(screen.getByTestId("platform-copy-preset-zongheng"))
    expect(screen.getByTestId("platform-copy-preview").textContent).toBe(
      "\u3000\u3000少年推开旧木门，直奔地下赌场，只见巷口血肉横飞。",
    )

    fireEvent.click(screen.getByTestId("platform-copy-desensitize-all"))
    expect(screen.getByTestId("platform-copy-desensitized-badge")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("platform-copy-reset-desensitize"))
    expect(screen.queryByTestId("platform-copy-desensitized-badge")).toBeNull()
  })

  it("忽略后置命中再脱敏前置不等长词条时，仍准确保持后置忽略态且不产生误报高亮", () => {
    const text = "涉事冰毒与血肉横飞"
    render(
      <PlatformCopyDialog
        open
        onOpenChange={() => {}}
        chapterMarkdown={text}
      />,
    )

    // 先忽略第 2 处（血肉横飞），再定点脱敏第 1 处（冰毒 -> 违禁散药，长度 +2）
    const ignoreButtons = screen.getAllByTestId(/^platform-copy-ignore-/)
    fireEvent.click(ignoreButtons[1]!)
    const desensitizeButtons = screen.getAllByTestId(/^platform-copy-desensitize-/)
    fireEvent.click(desensitizeButtons[0]!)

    expect(screen.getByTestId("platform-copy-preview").textContent).toBe("涉事违禁散药与血肉横飞")
    expect(screen.queryByTestId("platform-copy-mark-highRisk")).toBeNull()
    expect(screen.queryByTestId("platform-copy-strict-blocker")).toBeNull()
  })

  it("剪贴板写入失败时显式提示错误且不静默吞错", async () => {
    writeTextMock.mockRejectedValueOnce(new Error("permission denied"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    render(
      <PlatformCopyDialog
        open
        onOpenChange={() => {}}
        chapterMarkdown="干净正文一段。"
      />,
    )

    expect(screen.getByTestId("platform-copy-sensitive-clean")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("platform-copy-submit"))

    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledTimes(1)
    })
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })
})
