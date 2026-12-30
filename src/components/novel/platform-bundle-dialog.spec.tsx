// @vitest-environment jsdom
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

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
    "data-testid": testId,
  }: {
    children?: ReactNode
    onClick?: () => void
    "data-testid"?: string
  }) => (
    <button data-testid={testId} onClick={onClick}>
      {children}
    </button>
  ),
}))

import { PlatformBundleDialog } from "./platform-bundle-dialog"

const SAMPLE_CHAPTERS = [
  {
    chapterNumber: 1,
    title: "第一章 启程",
    body: "<!-- /beat 开篇钩子 -->\n林渊握紧**青霜剑**，望向[[青云宗|山门]]。",
    isFinal: true,
  },
  {
    chapterNumber: 2,
    title: "第二章 伏笔",
    body: "雨夜无声，残灯未灭。",
    isFinal: true,
  },
  {
    chapterNumber: 4,
    title: "第四章 断号测试",
    body: "他推开旧木门。",
    isFinal: true,
  },
  {
    chapterNumber: 5,
    title: "第五章 草稿",
    body: "尚在修改中的草稿。",
    isFinal: false,
  },
]

describe("PlatformBundleDialog (#131)", () => {
  beforeEach(() => {
    setupDomGlobals()
  })

  afterEach(() => {
    cleanup()
  })

  it("渲染默认纵横 Profile、检出断号告警、展示存稿跑道与只读 manifest SHA-256", () => {
    const onOpenChange = vi.fn()
    render(
      <PlatformBundleDialog
        open
        onOpenChange={onOpenChange}
        bookTitle="青云志"
        author="测试"
        chapters={SAMPLE_CHAPTERS}
        generatedAt="2026-12-30T00:00:00.000Z"
      />,
    )

    expect(screen.getByTestId("platform-bundle-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("platform-bundle-missing-chapters")).toBeInTheDocument()
    expect(screen.getByTestId("platform-bundle-runway-card")).toHaveAttribute(
      "data-runway-level",
      "critical",
    )

    const manifestText = screen.getByTestId("platform-bundle-manifest-preview").textContent ?? ""
    const parsed = JSON.parse(manifestText) as {
      profileId: string
      missingChapters: number[]
      bundleSha256: string
      chapterCount: number
    }
    expect(parsed.profileId).toBe("zongheng")
    expect(parsed.chapterCount).toBe(3)
    expect(parsed.missingChapters).toEqual([3])
    expect(parsed.bundleSha256).toMatch(/^[0-9a-f]{64}$/)

    fireEvent.click(screen.getByTestId("platform-bundle-close"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("切换平台至 weread 并勾选草稿、调低日更章数后即时更新 manifest 与跑道告警", () => {
    render(
      <PlatformBundleDialog
        open
        onOpenChange={() => {}}
        bookTitle="青云志"
        chapters={SAMPLE_CHAPTERS}
        generatedAt="2026-12-30T00:00:00.000Z"
      />,
    )

    const select = screen.getByTestId("platform-bundle-profile-select") as HTMLSelectElement
    fireEvent.change(select, { target: { value: "weread" } })

    const includeDrafts = screen.getByTestId("platform-bundle-include-drafts")
    fireEvent.click(includeDrafts)

    const warningInput = screen.getByTestId("platform-bundle-warning-days")
    fireEvent.change(warningInput, { target: { value: "4" } })

    expect(screen.getByTestId("platform-bundle-runway-card")).toHaveAttribute(
      "data-runway-level",
      "healthy",
    )

    const manifestText = screen.getByTestId("platform-bundle-manifest-preview").textContent ?? ""
    const parsed = JSON.parse(manifestText) as {
      profileId: string
      chapterCount: number
      volumes: Array<{ fileName: string }>
    }
    expect(parsed.profileId).toBe("weread")
    expect(parsed.chapterCount).toBe(4)
    expect(parsed.volumes[0].fileName).toContain("weread-vol01")
  })
})
