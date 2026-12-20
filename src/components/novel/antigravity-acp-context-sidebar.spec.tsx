// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { Foreshadowing } from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import {
  extractChapterFilesFromTree,
  formatUsageSummary,
} from "./antigravity-acp-context-helpers"
import {
  buildMechanicalGateFixPrompt,
  buildTranscriptMarkdownExport,
} from "./antigravity-acp-handoff-helpers"
import { AntigravityAcpContextSidebar } from "./antigravity-acp-context-sidebar"
import { AcpBackgroundPermissionBanner, AcpLivePlanPanel } from "./antigravity-acp-plan-banner"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  listChapterDrafts: vi.fn<() => Promise<ChapterDraft[]>>(),
  loadForeshadowingTracker: vi.fn(),
  getActiveForeshadowings: vi.fn<() => Foreshadowing[]>(),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mocks.listChapterDrafts(...(args as [])),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (...args: unknown[]) => mocks.loadForeshadowingTracker(...args),
    getActiveForeshadowings: (...args: unknown[]) => mocks.getActiveForeshadowings(...(args as [])),
  }
})

const SAMPLE_TREE: FileNode[] = [
  {
    name: "wiki",
    path: "C:/books/demo/wiki",
    is_dir: true,
    children: [
      {
        name: "chapters",
        path: "C:/books/demo/wiki/chapters",
        is_dir: true,
        children: [
          { name: "ch02.md", path: "C:/books/demo/wiki/chapters/ch02.md", is_dir: false },
          { name: "ch01.md", path: "C:/books/demo/wiki/chapters/ch01.md", is_dir: false },
          { name: "notes.md", path: "C:/books/demo/wiki/chapters/notes.md", is_dir: false },
        ],
      },
    ],
  },
]

beforeEach(() => {
  mocks.listChapterDrafts.mockReset()
  mocks.listChapterDrafts.mockResolvedValue([
    {
      id: "draft-1",
      chapterName: "第3章",
      content: "风雨欲来。",
      createdAt: 1_700_000_000_000,
      status: "draft",
      adoptionGate: { status: "passed" },
    },
    {
      id: "draft-saved",
      chapterName: "第2章",
      content: "已采纳。",
      createdAt: 1_700_000_000_500,
      status: "saved",
    },
  ])
  mocks.loadForeshadowingTracker.mockReset()
  mocks.loadForeshadowingTracker.mockResolvedValue({ items: [] })
  mocks.getActiveForeshadowings.mockReset()
  mocks.getActiveForeshadowings.mockReturnValue([
    {
      id: "fs-1",
      name: "断剑上的血纹",
      description: "第1章埋设，指向旧主身份",
      status: "planted",
      plantedChapter: 1,
      advancedChapters: [],
      relatedCharacters: [],
      relatedEvents: [],
      notes: "",
    },
  ])
})

afterEach(() => {
  cleanup()
})

describe("antigravity-acp-context-helpers", () => {
  it("extracts sorted chapters, formats usage tiers, redacts Bearer tokens in Markdown export, and formats mechanical gate fix prompts", () => {
    const chapters = extractChapterFilesFromTree(SAMPLE_TREE)
    expect(chapters.map((c) => c.name)).toEqual(["ch01.md", "ch02.md", "notes.md"])
    expect(chapters[0]?.chapterNumber).toBe(1)
    expect(chapters[2]?.chapterNumber).toBeNull()

    expect(formatUsageSummary(null)).toBeNull()
    expect(formatUsageSummary({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toBeNull()
    expect(formatUsageSummary({ inputTokens: 400, outputTokens: 100, totalTokens: 500 })).toBe(
      "500 tok · ↑400 ↓100",
    )
    expect(
      formatUsageSummary({ inputTokens: 1200, outputTokens: 300, totalTokens: 1500, cachedTokens: 600 }),
    ).toBe("1.50k tok · ↑1.20k ↓300 · cache 600")
    expect(formatUsageSummary({ inputTokens: 15000, outputTokens: 2000, totalTokens: 17000 })).toBe(
      "17.0k tok · ↑15.0k ↓2.00k",
    )
    expect(formatUsageSummary({ inputTokens: 1_100_000, outputTokens: 100_000, totalTokens: 1_200_000 })).toContain(
      "1.2M tok",
    )

    const mdZh = buildTranscriptMarkdownExport({
      slot: "writer",
      sessionId: "sess-abc12345",
      cumulativeUsage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
      lang: "zh-CN",
      transcript: [
        { id: "u1", role: "user", text: "起草第 3 章，auth Bearer secret99999" },
        {
          id: "a1",
          role: "assistant",
          text: "已完成起草，无令牌 Bearer secret88888。",
          tools: [{ id: "t1", title: "chapter.write Bearer secret77777", status: "completed" }],
          usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
        },
        { id: "s1", role: "system", text: "会话已创建" },
      ],
    })
    expect(mdZh).toContain("# Niko Buddy · Antigravity ACP 对话记录")
    expect(mdZh).not.toContain("secret99999")
    expect(mdZh).not.toContain("secret88888")
    expect(mdZh).not.toContain("secret77777")
    expect(mdZh).toContain("Bearer [REDACTED]")

    const mdEn = buildTranscriptMarkdownExport({
      slot: "reviewer",
      sessionId: null,
      lang: "en",
      transcript: [{ id: "a1", role: "assistant", text: "Looks good." }],
    })
    expect(mdEn).toContain("# Niko Buddy · Antigravity ACP Transcript")

    const report = {
      detailLevel: "compact" as const,
      verdict: "FAIL" as const,
      summary: { p0ErrorCount: 1, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 1, totalIssues: 2 },
      metricsSummary: { slopClassification: "high" as const, charCount: 2500 },
      issues: [{ priority: "P0" as const, gate: "continuity" as const, severity: "error" as const, message: "Time conflict", suggestion: "Fix hour" }],
      pinpointHits: [{ line: 5, term: "不禁", tier: "soft" as const, suggestion: "Use concrete verb" }],
    }
    const zhFix = buildMechanicalGateFixPrompt({
      draftId: "d-1",
      chapterName: "第3章",
      report: report as never,
      lang: "zh",
    })
    expect(zhFix).toContain("draft.patch")
    expect(zhFix).toContain("Consistency(P0) > Anti-AI(P1) > Quality(P2)")
    expect(zhFix).not.toContain("draft.accept")

    const enFix = buildMechanicalGateFixPrompt({
      draftId: "d-1",
      chapterName: "Chapter 3",
      report: report as never,
      lang: "en",
    })
    expect(enFix).toContain("draft.patch")
    expect(enFix).toContain("gate.check_mechanical")
    expect(enFix).not.toContain("draft.accept")
  })
})

describe("AntigravityAcpContextSidebar", () => {
  it("returns null when closed and performs zero disk I/O", () => {
    render(
      <AntigravityAcpContextSidebar
        open={false}
        onClose={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={SAMPLE_TREE}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId={null}
        sessionHistory={[]}
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
      />,
    )
    expect(screen.queryByTestId("acp-context-sidebar")).toBeNull()
    expect(mocks.listChapterDrafts).not.toHaveBeenCalled()
    expect(mocks.loadForeshadowingTracker).not.toHaveBeenCalled()
  })

  it("renders drafts, foreshadowing pre-fill, formal chapters, and clickable session history when open", async () => {
    const onSelectChapterFile = vi.fn()
    const onOpenDraftDrawer = vi.fn()
    const onPrefillPrompt = vi.fn()
    const onLoadHistorySession = vi.fn()
    const onClose = vi.fn()

    render(
      <AntigravityAcpContextSidebar
        open={true}
        onClose={onClose}
        projectPath="C:/books/demo"
        fileTree={SAMPLE_TREE}
        selectedFile="C:/books/demo/wiki/chapters/ch01.md"
        activeSlot="writer"
        activeSessionId="sess-current-1"
        sessionHistory={[
          {
            sessionId: "sess-current-1",
            cwd: "C:/books/demo",
            mcpProfile: "writer-sub",
            attachedLocalMcp: true,
            createdAt: 1_700_000_002_000,
          },
          {
            sessionId: "sess-older-2",
            cwd: "C:/books/demo",
            mcpProfile: "writer-sub",
            attachedLocalMcp: false,
            createdAt: 1_700_000_001_000,
          },
        ]}
        supportsLoadSession={true}
        busy={false}
        prompting={false}
        onSelectChapterFile={onSelectChapterFile}
        onOpenDraftDrawer={onOpenDraftDrawer}
        onPrefillPrompt={onPrefillPrompt}
        onLoadHistorySession={onLoadHistorySession}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("acp-context-sidebar-drafts")).toHaveTextContent("第3章")
    })
    expect(screen.getByTestId("acp-context-sidebar-drafts")).not.toHaveTextContent("第2章")

    fireEvent.click(screen.getByTestId("acp-context-sidebar-open-drafts"))
    expect(onOpenDraftDrawer).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("acp-context-foreshadowing-prefill-fs-1"))
    expect(onPrefillPrompt).toHaveBeenCalledWith(expect.stringContaining("断剑上的血纹"))

    fireEvent.click(screen.getByTestId("acp-context-chapter-2"))
    expect(onSelectChapterFile).toHaveBeenCalledWith("C:/books/demo/wiki/chapters/ch02.md")

    fireEvent.click(screen.getByTestId("acp-history-load-sess-older-2"))
    expect(onLoadHistorySession).toHaveBeenCalledWith("sess-older-2", "C:/books/demo")

    fireEvent.click(screen.getByTestId("acp-context-sidebar-close"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("handles refresh click, empty sections, and disk read rejections gracefully", async () => {
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("draft io error"))
    mocks.loadForeshadowingTracker.mockRejectedValueOnce(new Error("tracker io error"))

    render(
      <AntigravityAcpContextSidebar
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/empty"
        fileTree={[]}
        selectedFile={null}
        activeSlot="writer"
        activeSessionId={null}
        sessionHistory={[]}
        supportsLoadSession={false}
        busy={false}
        prompting={false}
        onSelectChapterFile={vi.fn()}
        onOpenDraftDrawer={vi.fn()}
        onPrefillPrompt={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.listChapterDrafts).toHaveBeenCalledTimes(1)
    })
    mocks.listChapterDrafts.mockResolvedValueOnce([])
    mocks.loadForeshadowingTracker.mockResolvedValueOnce({ items: [] })
    mocks.getActiveForeshadowings.mockReturnValueOnce([])
    fireEvent.click(screen.getByTestId("acp-context-sidebar-refresh"))
    await waitFor(() => {
      expect(mocks.listChapterDrafts).toHaveBeenCalledTimes(2)
    })
  })
})

describe("AcpBackgroundPermissionBanner & AcpLivePlanPanel", () => {
  it("renders null when empty and renders interactive jump buttons and plan statuses when populated", () => {
    const t = ((key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key) as never
    const onSwitchSlot = vi.fn()

    const { rerender } = render(
      <>
        <AcpBackgroundPermissionBanner backgroundPermissionSlots={[]} busy={false} onSwitchSlot={onSwitchSlot} t={t} />
        <AcpLivePlanPanel planEntries={[]} t={t} />
      </>,
    )
    expect(screen.queryByTestId("acp-background-permission-banner")).toBeNull()
    expect(screen.queryByTestId("acp-live-plan-panel")).toBeNull()

    rerender(
      <>
        <AcpBackgroundPermissionBanner
          backgroundPermissionSlots={[{ slot: "reviewer", count: 2 }]}
          busy={false}
          onSwitchSlot={onSwitchSlot}
          t={t}
        />
        <AcpLivePlanPanel
          planEntries={[
            { content: "Prepare chapter context", status: "completed", priority: "high" },
            { content: "Draft chapter 5", status: "in_progress", priority: "high" },
            { content: "Run mechanical gate", status: "pending", priority: "medium" },
          ]}
          t={t}
        />
      </>,
    )
    expect(screen.getByTestId("acp-background-permission-banner")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("acp-bg-perm-jump-reviewer"))
    expect(onSwitchSlot).toHaveBeenCalledWith("reviewer")

    const planPanel = screen.getByTestId("acp-live-plan-panel")
    expect(planPanel).toHaveTextContent("Prepare chapter context")
    expect(planPanel).toHaveTextContent("Draft chapter 5")
    expect(planPanel).toHaveTextContent("Run mechanical gate")
  })
})
