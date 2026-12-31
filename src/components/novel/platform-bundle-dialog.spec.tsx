// @vitest-environment jsdom
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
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

  it("#208-9: 已发章数输入框自动扣减已发布章节，不把全书已写章节误算为存稿跑道", () => {
    const chapters = Array.from({ length: 10 }, (_, idx) => ({
      chapterNumber: idx + 1,
      title: `第${idx + 1}章`,
      body: `第${idx + 1}章正文。`,
      isFinal: true,
      isPublished: idx < 9,
    }))

    render(
      <PlatformBundleDialog
        open
        onOpenChange={() => {}}
        bookTitle="连载长篇"
        chapters={chapters}
        generatedAt="2026-12-30T00:00:00.000Z"
      />,
    )

    const publishedInput = screen.getByTestId(
      "platform-bundle-published-chapters",
    ) as HTMLInputElement
    expect(publishedInput.value).toBe("9")
    // 仅剩 1 章未发存稿，日更 2 章 -> critical
    expect(screen.getByTestId("platform-bundle-runway-card")).toHaveAttribute(
      "data-runway-level",
      "critical",
    )

    // 手动将已发章数调低至 0（且调低预警阈值至 5 天）-> 变为 healthy
    fireEvent.change(publishedInput, { target: { value: "0" } })
    fireEvent.change(screen.getByTestId("platform-bundle-daily-release"), {
      target: { value: "1" },
    })
    expect(screen.getByTestId("platform-bundle-runway-card")).toHaveAttribute(
      "data-runway-level",
      "healthy",
    )
  })

  it("#208-9: 弹窗落盘导出按钮真实写出全部分卷 TXT 与 publish-manifest.json 并拦截非法目录", async () => {
    const createExportDir = vi.fn(async () => {})
    const writeExportFile = vi.fn(async () => {})
    const onExported = vi.fn()
    const pickDirectory = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("C:/exports/bundle-out")
      .mockResolvedValueOnce("C:/proj/.novel/forbidden")
      .mockResolvedValueOnce(null)

    render(
      <PlatformBundleDialog
        open
        onOpenChange={() => {}}
        projectPath="C:/proj"
        bookTitle="青云志"
        author="测试"
        chapters={SAMPLE_CHAPTERS}
        generatedAt="2026-12-30T00:00:00.000Z"
        pickDirectory={pickDirectory}
        createExportDir={createExportDir}
        writeExportFile={writeExportFile}
        onExported={onExported}
      />,
    )

    // 1. 正常导出：写出卷文件 + publish-manifest.json
    fireEvent.click(screen.getByTestId("platform-bundle-export"))
    await waitFor(() =>
      expect(screen.getByTestId("platform-bundle-export-status")).toBeInTheDocument(),
    )
    expect(createExportDir).toHaveBeenCalledWith("C:/exports/bundle-out")
    expect(writeExportFile).toHaveBeenCalledTimes(2)
    expect(writeExportFile).toHaveBeenNthCalledWith(
      1,
      "C:/exports/bundle-out/zongheng-vol01-ch001-ch004.txt",
      expect.any(String),
    )
    expect(writeExportFile).toHaveBeenNthCalledWith(
      2,
      "C:/exports/bundle-out/publish-manifest.json",
      expect.stringContaining('"profileId": "zongheng"'),
    )
    expect(onExported).toHaveBeenCalledTimes(1)

    // 2. 选择内部受保护目录（含 .novel）时拦截且不落盘
    createExportDir.mockClear()
    writeExportFile.mockClear()
    fireEvent.click(screen.getByTestId("platform-bundle-export"))
    await waitFor(() =>
      expect(screen.getByTestId("platform-bundle-export-error")).toBeInTheDocument(),
    )
    expect(createExportDir).not.toHaveBeenCalled()
    expect(writeExportFile).not.toHaveBeenCalled()

    // 3. 取消目录选择时不报错也不写入
    fireEvent.click(screen.getByTestId("platform-bundle-export"))
    await waitFor(() => expect(pickDirectory).toHaveBeenCalledTimes(3))
    expect(writeExportFile).not.toHaveBeenCalled()
  })

  it("#208-9: 落盘失败时展示错误提示；无 pickDirectory 时回退写入 projectPath 下默认子目录", async () => {
    const createExportDir = vi.fn(async () => {})
    const writeExportFile = vi.fn(async () => {
      throw new Error("EACCES disk readonly")
    })

    render(
      <PlatformBundleDialog
        open
        onOpenChange={() => {}}
        projectPath="C:/proj"
        defaultFolderName="exports"
        bookTitle="青云志"
        chapters={SAMPLE_CHAPTERS}
        generatedAt="2026-12-30T00:00:00.000Z"
        createExportDir={createExportDir}
        writeExportFile={writeExportFile}
      />,
    )

    fireEvent.click(screen.getByTestId("platform-bundle-export"))
    await waitFor(() =>
      expect(screen.getByTestId("platform-bundle-export-error")).toBeInTheDocument(),
    )
    expect(createExportDir).toHaveBeenCalledWith("C:/proj/exports/platform-bundle-zongheng")
    expect(screen.getByTestId("platform-bundle-export-error").textContent).toContain(
      "EACCES disk readonly",
    )
  })
})
