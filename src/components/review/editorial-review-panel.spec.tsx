// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, waitFor } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import { toast } from "@/lib/toast"

interface MockAnnotation {
  id: string
  chapterNumber: number
  lineStart: number
  lineEnd: number
  quote: string
  category: "logic" | "wording" | "pacing" | "tone" | "continuity"
  severity: "p0" | "p1" | "p2"
  comment: string
  suggestedReplacement?: string
  status: "open" | "compiled" | "resolved"
  createdAt: string
  updatedAt: string
}

let mockStore: MockAnnotation[] = []

const mockListAnnotations = vi.fn(async (_projectPath: string, filter?: { chapterNumber?: number }) => {
  return mockStore.filter((item) => filter?.chapterNumber === undefined || item.chapterNumber === filter.chapterNumber)
})

const mockUpsertAnnotation = vi.fn(async (_projectPath: string, input: Omit<MockAnnotation, "id" | "status" | "createdAt" | "updatedAt">) => {
  const created: MockAnnotation = {
    id: `ann-${mockStore.length + 1}`,
    ...input,
    status: "open",
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  }
  mockStore = [...mockStore, created]
  return created
})

const mockResolveAnnotation = vi.fn(async (_projectPath: string, id: string, status: "open" | "compiled" | "resolved") => {
  mockStore = mockStore.map((item) => (item.id === id ? { ...item, status } : item))
  return mockStore.find((item) => item.id === id)
})

const mockCompilePatchPlan = vi.fn(async (_projectPath: string, options: { chapterNumber: number; draftContent: string; draftSha256: string }) => {
  const matched = mockStore
    .filter((item) => item.status === "open" && item.suggestedReplacement !== undefined && options.draftContent.includes(item.quote))
  const edits = matched.map((item) => ({
    find: item.quote,
    replace: item.suggestedReplacement!,
  }))
  const editOrigins = matched.map((item) => ({
    annotationId: item.id,
    lineStart: item.lineStart,
    lineEnd: item.lineEnd,
    severity: item.severity,
  }))
  return {
    chapterNumber: options.chapterNumber,
    expectedSha256: options.draftSha256,
    edits,
    editOrigins,
    manualGuidance: [],
    unmatchedAnnotations: [],
    readyForDraftPatch: edits.length > 0,
  }
})

const mockAnalyzeTtsReadability = vi.fn((text: string) => ({
  score: text.includes("以经") ? 88 : 100,
  passed: !text.includes("以经"),
  totalChars: text.length,
  estimatedReadSeconds: Math.max(1, Math.round(text.length / 4.5)),
  issueCounts: {
    tongue_twister: 0,
    stutter_repeat: 0,
    long_breath_clause: 0,
    homophone_confusion: text.includes("以经") ? 1 : 0,
  },
  issues: text.includes("以经")
    ? [
        {
          kind: "homophone_confusion" as const,
          severity: "p1" as const,
          lineNumber: 1,
          excerpt: "以经",
          detail: "同音错字：『以经』应作『已经』",
          suggestion: "建议修订为『已经』",
        },
      ]
    : [],
}))

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    listEditorialAnnotations: (...args: unknown[]) => mockListAnnotations(...(args as [string, { chapterNumber?: number }?])),
    upsertEditorialAnnotation: (...args: unknown[]) => mockUpsertAnnotation(...(args as [string, Omit<MockAnnotation, "id" | "status" | "createdAt" | "updatedAt">])),
    resolveEditorialAnnotation: (...args: unknown[]) => mockResolveAnnotation(...(args as [string, string, "open" | "compiled" | "resolved"])),
    compileEditorialPatchPlan: (...args: unknown[]) => mockCompilePatchPlan(...(args as [string, { chapterNumber: number; draftContent: string; draftSha256: string }])),
    analyzeTtsReadability: (text: string) => mockAnalyzeTtsReadability(text),
  }
})

import { EditorialReviewPanel } from "./editorial-review-panel"

setupDomGlobals()

describe("EditorialReviewPanel", () => {
  beforeEach(() => {
    mockStore = []
    vi.clearAllMocks()
    mockListAnnotations.mockImplementation(async (_projectPath: string, filter?: { chapterNumber?: number }) => {
      return mockStore.filter((item) => filter?.chapterNumber === undefined || item.chapterNumber === filter.chapterNumber)
    })
    Reflect.deleteProperty(window, "speechSynthesis")
    Reflect.deleteProperty(window, "SpeechSynthesisUtterance")
  })

  afterEach(() => {
    cleanup()
  })

  it("无 Web Speech 时优雅展示降级提示与声学徽章，并支持修订差异对照切换", async () => {
    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        chapterTitle="暗潮"
        content={"他以经合上账册。\n雨落青阶。"}
        previousContent={"他已经合上账册。\n风起长街。"}
      />,
    )

    await waitFor(() => {
      expect(mockListAnnotations).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByTestId("tts-unsupported-badge")).toBeInTheDocument()
    expect(screen.getByTestId("tts-readability-badge")).toHaveTextContent("88")

    fireEvent.click(screen.getByTestId("tts-readability-badge"))
    expect(screen.getByTestId("tts-readability-issues")).toHaveTextContent("同音错字")

    fireEvent.click(screen.getByTestId("editorial-diff-toggle"))
    expect(screen.getByTestId("editorial-diff-viewer")).toHaveTextContent("风起长街。")
    expect(screen.getByTestId("editorial-diff-viewer")).toHaveTextContent("雨落青阶。")
  })

  it("支持录入结构化批注、状态切换以及一键编译 draft.patch 施工单", async () => {
    const onCompiled = vi.fn()
    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content={"裴玄度沉默片刻，转身离去。\n堂下众人屏息。"}
        onPatchPlanCompiled={onCompiled}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("editorial-annotation-empty")).toBeInTheDocument()
    })

    fireEvent.change(screen.getByTestId("annotation-quote-input"), {
      target: { value: "裴玄度沉默片刻，转身离去。" },
    })
    fireEvent.change(screen.getByTestId("annotation-category-select"), {
      target: { value: "tone" },
    })
    fireEvent.change(screen.getByTestId("annotation-severity-select"), {
      target: { value: "p0" },
    })
    fireEvent.change(screen.getByTestId("annotation-comment-input"), {
      target: { value: "此处改冷酷逼宫" },
    })
    fireEvent.change(screen.getByTestId("annotation-replacement-input"), {
      target: { value: "裴玄度按剑逼视阶下。" },
    })
    fireEvent.click(screen.getByTestId("annotation-submit-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("editorial-annotation-item-ann-1")).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("editorial-patch-plan-preview")).toBeInTheDocument()
    })
    expect(screen.getByTestId("patch-plan-sha256").textContent).toMatch(/[0-9a-f]{64}/)
    expect(screen.getByTestId("patch-plan-edits-count")).toHaveTextContent("1")
    expect(onCompiled).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("annotation-toggle-ann-1"))
    await waitFor(() => {
      expect(mockResolveAnnotation).toHaveBeenCalledWith("/tmp/book", "ann-1", "resolved")
    })
  })

  it("支持 Web Speech API 朗读播放、语速切换与停止", async () => {
    const speak = vi.fn()
    const pause = vi.fn()
    const resume = vi.fn()
    const cancel = vi.fn()

    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }

    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: { speak, pause, resume, cancel },
    })
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: MockUtterance,
    })

    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content="细雨敲打青瓦。"
      />,
    )

    await waitFor(() => {
      expect(mockListAnnotations).toHaveBeenCalledTimes(1)
    })
    fireEvent.change(screen.getByTestId("tts-rate-select"), { target: { value: "1.5" } })
    fireEvent.click(screen.getByTestId("tts-play-btn"))
    expect(speak).toHaveBeenCalledTimes(1)
    const uttered = speak.mock.calls[0]?.[0] as MockUtterance
    expect(uttered.rate).toBe(1.5)

    fireEvent.click(screen.getByTestId("tts-pause-btn"))
    expect(pause).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("tts-stop-btn"))
    expect(cancel).toHaveBeenCalled()
  })

  it("Issue #151: 章节切换重置施工单与差异视图，且丢弃过期的慢速批注请求", async () => {
    let resolveSlowCh12: ((items: MockAnnotation[]) => void) | null = null
    const ch12Annotation: MockAnnotation = {
      id: "ann-ch12",
      chapterNumber: 12,
      lineStart: 1,
      lineEnd: 1,
      quote: "第12章旧句",
      category: "wording",
      severity: "p1",
      comment: "旧章慢响应批注",
      suggestedReplacement: "第12章新句",
      status: "open",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    }
    const ch13Annotation: MockAnnotation = {
      id: "ann-ch13",
      chapterNumber: 13,
      lineStart: 1,
      lineEnd: 1,
      quote: "第13章正文",
      category: "logic",
      severity: "p0",
      comment: "新章批注",
      status: "open",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    }
    mockStore = [ch12Annotation]

    let callCount = 0
    mockListAnnotations.mockImplementation(async (_projectPath: string, filter?: { chapterNumber?: number }) => {
      callCount += 1
      if (callCount === 1) {
        return [ch12Annotation]
      }
      if (filter?.chapterNumber === 12) {
        return await new Promise<MockAnnotation[]>((resolve) => {
          resolveSlowCh12 = resolve
        })
      }
      return [ch13Annotation]
    })

    const { rerender } = render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content="第12章旧句"
        previousContent="第12章上一版"
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("editorial-annotation-item-ann-ch12")).toBeInTheDocument()
    })

    // 打开差异视图并生成第 12 章施工单
    fireEvent.click(screen.getByTestId("editorial-diff-toggle"))
    expect(screen.getByTestId("editorial-diff-viewer")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("editorial-patch-plan-preview")).toBeInTheDocument()
    })

    // 触发一次慢速 Ch.12 刷新（通过切换后再切回或直接切换），模拟 Ch.12 慢请求在 Ch.13 之后才返回
    rerender(
      <EditorialReviewPanel
        projectPath="/tmp/book-slow"
        chapterNumber={12}
        content="第12章旧句"
        previousContent="第12章上一版"
      />,
    )
    expect(screen.queryByTestId("editorial-patch-plan-preview")).not.toBeInTheDocument()
    expect(screen.queryByTestId("editorial-diff-viewer")).not.toBeInTheDocument()

    // 立刻切到第 13 章
    rerender(
      <EditorialReviewPanel
        projectPath="/tmp/book-slow"
        chapterNumber={13}
        content="第13章正文"
        previousContent="第13章上一版"
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("editorial-annotation-item-ann-ch13")).toBeInTheDocument()
    })

    // 迟到的 Ch.12 响应此时落回，不得覆盖 Ch.13 的列表
    expect(resolveSlowCh12).not.toBeNull()
    resolveSlowCh12!([ch12Annotation])
    await waitFor(() => {
      expect(screen.getByTestId("editorial-annotation-item-ann-ch13")).toBeInTheDocument()
    })
    expect(screen.queryByTestId("editorial-annotation-item-ann-ch12")).not.toBeInTheDocument()
  })

  it("Issue #151: TTS 按句朗读高亮、一键打锚点批注且换章时自动取消朗读", async () => {
    const spokenUtterances: MockUtterance[] = []
    const speak = vi.fn((u: MockUtterance) => {
      spokenUtterances.push(u)
    })
    const pause = vi.fn()
    const resume = vi.fn()
    const cancel = vi.fn()

    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }

    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: { speak, pause, resume, cancel },
    })
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: MockUtterance,
    })

    const { rerender } = render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content="第一句风雨大作。第二句剑光一闪。"
      />,
    )

    await waitFor(() => {
      expect(mockListAnnotations).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByTestId("tts-play-btn"))
    expect(speak).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("tts-active-sentence")).toHaveAttribute("data-tts-active", "true")
    expect(screen.getByTestId("tts-active-sentence")).toHaveTextContent("[1/2]")
    expect(screen.getByTestId("tts-active-sentence")).toHaveTextContent("第一句风雨大作。")

    // 推进到第 2 句
    act(() => {
      spokenUtterances[0]?.onend?.()
    })
    await waitFor(() => {
      expect(screen.getByTestId("tts-active-sentence")).toHaveTextContent("[2/2]")
    })
    expect(screen.getByTestId("tts-active-sentence")).toHaveTextContent("第二句剑光一闪。")

    // 一键将当前句填入批注锚点输入框
    fireEvent.click(screen.getByTestId("tts-anchor-annotate-btn"))
    expect((screen.getByTestId("annotation-quote-input") as HTMLInputElement).value).toBe("第二句剑光一闪。")

    // 换章自动取消 speechSynthesis 并清空高亮句
    cancel.mockClear()
    rerender(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={13}
        content="新章节第一句。"
      />,
    )
    expect(cancel).toHaveBeenCalled()
    expect(screen.queryByTestId("tts-active-sentence")).not.toBeInTheDocument()
  })

  it("Issue #184 F-05: 朗读中途切换语速后，下一句立刻使用最新语速而非闭包旧值", async () => {
    const spokenUtterances: Array<{ text: string; rate: number; onend: (() => void) | null }> = []
    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: vi.fn((u: MockUtterance) => spokenUtterances.push(u)),
        pause: vi.fn(),
        resume: vi.fn(),
        cancel: vi.fn(),
      },
    })
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: MockUtterance,
    })

    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content="第一句开场。第二句加速。第三句再加速。"
      />,
    )
    await waitFor(() => expect(mockListAnnotations).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("tts-play-btn"))
    expect(spokenUtterances).toHaveLength(1)
    expect(spokenUtterances[0]?.rate).toBe(1.0)

    // 播放中将语速调至 1.5x，不停止朗读，下一句应立即采用 1.5x
    fireEvent.change(screen.getByTestId("tts-rate-select"), { target: { value: "1.5" } })
    act(() => {
      spokenUtterances[0]?.onend?.()
    })
    expect(spokenUtterances).toHaveLength(2)
    expect(spokenUtterances[1]?.rate).toBe(1.5)

    // 再调至 2.0x，第三句应立即采用 2.0x
    fireEvent.change(screen.getByTestId("tts-rate-select"), { target: { value: "2" } })
    act(() => {
      spokenUtterances[1]?.onend?.()
    })
    expect(spokenUtterances).toHaveLength(3)
    expect(spokenUtterances[2]?.rate).toBe(2.0)
  })

  it("Issue #184 F-05: TTS 分句保留中文右引号与右括号，不将闭合标点遗留在下一句开头", async () => {
    const spokenTexts: string[] = []
    const utterances: Array<{ onend: (() => void) | null }> = []
    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: vi.fn((u: MockUtterance) => {
          spokenTexts.push(u.text)
          utterances.push(u)
        }),
        pause: vi.fn(),
        resume: vi.fn(),
        cancel: vi.fn(),
      },
    })
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: MockUtterance,
    })

    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content="「他走了。」她低声说：“真的吗？！”（注：详见《卷一》。）下一句。"
      />,
    )
    await waitFor(() => expect(mockListAnnotations).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("tts-play-btn"))
    for (let i = 0; i < 4; i += 1) {
      act(() => {
        utterances[i]?.onend?.()
      })
    }

    expect(spokenTexts).toEqual([
      "「他走了。」",
      "她低声说：“真的吗？！”",
      "（注：详见《卷一》。）",
      "下一句。",
    ])
  })

  it("Issue #184 F-05: TTS 正确剥离空 frontmatter (---\\n---) 与常规 frontmatter，不朗读分隔线", async () => {
    const spokenTexts: string[] = []
    class MockUtterance {
      text: string
      lang = ""
      rate = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: vi.fn((u: MockUtterance) => spokenTexts.push(u.text)),
        pause: vi.fn(),
        resume: vi.fn(),
        cancel: vi.fn(),
      },
    })
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: MockUtterance,
    })

    // 1. 纯空 frontmatter：无正文可朗读，播放按钮禁用
    const { rerender } = render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content={"---\n---"}
      />,
    )
    await waitFor(() => expect(mockListAnnotations).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId("tts-play-btn")).toBeDisabled()

    // 2. 空 frontmatter + 正文：只朗读正文
    rerender(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content={"---\n---\n空头之后的正文。"}
      />,
    )
    fireEvent.click(screen.getByTestId("tts-play-btn"))
    expect(spokenTexts).toEqual(["空头之后的正文。"])

    // 3. 常规 frontmatter + 正文：剥离元数据仅朗读正文
    spokenTexts.length = 0
    rerender(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content={"---\ntitle: 暗潮\n---\n常规正文第一句。"}
      />,
    )
    fireEvent.click(screen.getByTestId("tts-play-btn"))
    expect(spokenTexts).toEqual(["常规正文第一句。"])
  })

  it("Issue #184 F-05: 施工单复制支持成功提示、剪贴板失败兜底告警与无剪贴板环境提示，不产生未捕获拒绝", async () => {
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => {})
    const originalClipboard = navigator.clipboard
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    try {
      render(
        <EditorialReviewPanel
          projectPath="/tmp/book"
          chapterNumber={12}
          content="裴玄度沉默片刻。"
        />,
      )
      await waitFor(() => expect(mockListAnnotations).toHaveBeenCalledTimes(1))
      fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))
      await waitFor(() => expect(screen.getByTestId("patch-plan-copy-btn")).toBeInTheDocument())

      // 1. 正常复制
      fireEvent.click(screen.getByTestId("patch-plan-copy-btn"))
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId("patch-plan-copy-error")).not.toBeInTheDocument()
      expect(toastErrorSpy).not.toHaveBeenCalled()

      // 2. 剪贴板拒绝：捕获异常并向用户展示告警与 toast
      writeText.mockRejectedValueOnce(new Error("clipboard denied"))
      fireEvent.click(screen.getByTestId("patch-plan-copy-btn"))
      const alert = await screen.findByTestId("patch-plan-copy-error")
      expect(alert).toHaveAttribute("role", "alert")
      expect(alert.textContent).toContain("clipboard denied")
      expect(toastErrorSpy).toHaveBeenCalledTimes(1)

      // 3. 无 navigator.clipboard 环境：优雅提示而非静默无响应
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      })
      fireEvent.click(screen.getByTestId("patch-plan-copy-btn"))
      await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(2))
      expect(screen.getByTestId("patch-plan-copy-error")).toHaveAttribute("role", "alert")
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
      toastErrorSpy.mockRestore()
    }
  })

  it("Issue #184 F-05: 传入 candidateContent 时保持正式章为旧版(-)、候选草稿为新版(+)并显示方向标识", async () => {
    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        content="正式章旧句。"
        candidateContent="候选草稿新句。"
        diffDirectionLabel="正式章 (-) → 草稿 (+)"
      />,
    )
    await waitFor(() => expect(mockListAnnotations).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("editorial-diff-toggle"))
    const viewer = screen.getByTestId("editorial-diff-viewer")
    expect(screen.getByTestId("editorial-diff-direction")).toHaveTextContent("正式章 (-) → 草稿 (+)")
    expect(viewer.querySelector('[data-diff-kind="removed"]')?.textContent).toContain("正式章旧句。")
    expect(viewer.querySelector('[data-diff-kind="added"]')?.textContent).toContain("候选草稿新句。")
  })

  it("#176.3: 施工单卡片「预填派发给 ACP」按钮预填 writer 槽且严守 autoSend: false", async () => {
    const { useAntigravityAcpStore } = await import("@/stores/antigravity-acp-store")
    const { useWikiStore } = await import("@/stores/wiki-store")
    const acp = useAntigravityAcpStore.getState()
    const handoffSpy = vi.spyOn(acp, "requestSlotHandoff")
    const composerSpy = vi.spyOn(acp, "setComposerText")
    const setActiveViewSpy = vi.spyOn(useWikiStore.getState(), "setActiveView").mockImplementation(() => {})
    mockStore = [
      {
        id: "ann-acp-1",
        chapterNumber: 12,
        lineStart: 1,
        lineEnd: 1,
        quote: "裴玄度沉默片刻。",
        category: "tone",
        severity: "p0",
        comment: "改冷酷",
        suggestedReplacement: "裴玄度按剑而立。",
        status: "open",
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      },
    ]

    render(
      <EditorialReviewPanel
        projectPath="/tmp/book"
        chapterNumber={12}
        chapterTitle="暗潮"
        content="裴玄度沉默片刻。"
      />,
    )
    await waitFor(() => expect(screen.getByTestId("editorial-annotation-item-ann-acp-1")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))
    const dispatchBtn = await screen.findByTestId("patch-plan-dispatch-acp-btn")
    fireEvent.click(dispatchBtn)

    expect(handoffSpy).toHaveBeenCalledWith("writer")
    expect(composerSpy).toHaveBeenCalledWith(expect.stringContaining("裴玄度按剑而立。"))
    expect(setActiveViewSpy).toHaveBeenCalledWith("antigravityAcp")
    expect(useAntigravityAcpStore.getState().slots.writer.prompting).toBe(false)
    handoffSpy.mockRestore()
    composerSpy.mockRestore()
    setActiveViewSpy.mockRestore()
  })

  it("#209-6 & #209-10: passes project character roster to PovHeadHopBadge and resets MobileReaderSimulator across project/chapter switches", async () => {
    const charMod = await import("@/lib/novel/character")
    const canonMod = await import("@/lib/novel/canon")
    const charSpy = vi.spyOn(charMod, "loadCharacterStates").mockResolvedValue({
      lastUpdated: "2026-12-30T00:00:00.000Z",
      characters: [
        {
          characterName: "林渊",
          currentLocation: "青云峰",
          status: "正常",
          equipment: [],
          abilities: [],
          relationships: {},
          isAlive: true,
          lastUpdatedChapter: 1,
          lastUpdatedAt: "2026-12-30T00:00:00.000Z",
        },
      ],
    })
    const aliasSpy = vi.spyOn(canonMod, "loadEntityAliases").mockResolvedValue({
      version: 1,
      aliases: { 林渊: ["林师兄"] },
      lastUpdated: "2026-12-30T00:00:00.000Z",
    })

    try {
      const { rerender } = render(
        <EditorialReviewPanel
          projectPath="/tmp/book-a"
          chapterNumber={3}
          chapterTitle="夜雨"
          content="林渊推开院门，抬眼望向檐下明月，高墙之外寂静无声。"
        />,
      )
      await waitFor(() => expect(mockListAnnotations).toHaveBeenCalledTimes(1))

      // 打开 POV 头跳检查：懒加载项目角色表并透传给 PovHeadHopBadge
      fireEvent.click(screen.getByTestId("editorial-pov-head-hop-toggle"))
      await waitFor(() => {
        expect(charSpy).toHaveBeenCalledWith("/tmp/book-a")
        expect(aliasSpy).toHaveBeenCalledWith("/tmp/book-a")
      })
      const povBadge = await screen.findByTestId("pov-head-hop-badge")
      await waitFor(() => {
        expect(povBadge.textContent).toContain("林渊")
      })

      // 打开手机端模拟阅读器并在切章时确认因 key 变更而重新挂载
      fireEvent.click(screen.getByTestId("editorial-mobile-simulator-toggle"))
      const firstSim = await screen.findByTestId("mobile-reader-simulator")
      rerender(
        <EditorialReviewPanel
          projectPath="/tmp/book-b"
          chapterNumber={4}
          chapterTitle="破晓"
          content="新书第四章正文内容。"
        />,
      )
      await waitFor(() => {
        const nextSim = screen.getByTestId("mobile-reader-simulator")
        expect(nextSim).not.toBe(firstSim)
      })
    } finally {
      charSpy.mockRestore()
      aliasSpy.mockRestore()
    }
  })
})
