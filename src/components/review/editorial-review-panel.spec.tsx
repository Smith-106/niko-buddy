// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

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

vi.mock("@/lib/novel/review", () => ({
  listEditorialAnnotations: (...args: unknown[]) => mockListAnnotations(...(args as [string, { chapterNumber?: number }?])),
  upsertEditorialAnnotation: (...args: unknown[]) => mockUpsertAnnotation(...(args as [string, Omit<MockAnnotation, "id" | "status" | "createdAt" | "updatedAt">])),
  resolveEditorialAnnotation: (...args: unknown[]) => mockResolveAnnotation(...(args as [string, string, "open" | "compiled" | "resolved"])),
  compileEditorialPatchPlan: (...args: unknown[]) => mockCompilePatchPlan(...(args as [string, { chapterNumber: number; draftContent: string; draftSha256: string }])),
  analyzeTtsReadability: (text: string) => mockAnalyzeTtsReadability(text),
}))

import { EditorialReviewPanel } from "./editorial-review-panel"

setupDomGlobals()

describe("EditorialReviewPanel", () => {
  beforeEach(() => {
    mockStore = []
    vi.clearAllMocks()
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
})
