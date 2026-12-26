// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { AntigravityAcpDraftDrawer } from "./antigravity-acp-draft-drawer"

const mocks = vi.hoisted(() => ({
  listChapterDrafts: vi.fn<() => Promise<ChapterDraft[]>>(),
  resolveChapterDraftAdoptionTarget: vi.fn<() => Promise<string>>(),
  acceptDraftAndIngest: vi.fn(),
  createMainControlAcceptSeam: vi.fn(),
  runMechanicalGateForMcp: vi.fn(),
  listStagedSnapshots: vi.fn(
    async () =>
      [] as Array<{
        chapterNumber: number
        path: string
        stagedAt: string
        sha256: string
        summaryPreview: string
        rawSnapshotJson: string
      }>,
  ),
  removeStagedSnapshot: vi.fn(async () => true),
  fileExists: vi.fn(async () => false),
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
  bumpDataVersion: vi.fn(),
  storeState: {
    dataVersion: 1,
    novelConfig: { autoIngestOnSave: true } as Record<string, unknown>,
    llmConfig: { provider: "openai", model: "gpt-test", apiKey: "k", baseUrl: "" } as Record<string, unknown>,
  },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (...args: unknown[]) => mocks.fileExists(...(args as [])),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mocks.listChapterDrafts(...(args as [])),
    resolveChapterDraftAdoptionTarget: (...args: unknown[]) =>
      mocks.resolveChapterDraftAdoptionTarget(...(args as [])),
    beginDraftConfirmation: vi.fn(async () => ({})),
    cancelDraftConfirmation: vi.fn(async () => ({})),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    createMainControlAcceptSeam: (...args: unknown[]) => mocks.createMainControlAcceptSeam(...args),
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    acceptDraftAndIngest: (...args: unknown[]) => mocks.acceptDraftAndIngest(...args),
  }
})

vi.mock("@/lib/mcp/mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: (...args: unknown[]) => mocks.runMechanicalGateForMcp(...args),
  }
})

vi.mock("@/lib/mcp/snapshot-staging-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/snapshot-staging-tool")>()
  return {
    ...actual,
    listStagedSnapshots: (...args: unknown[]) => mocks.listStagedSnapshots(...(args as [])),
    removeStagedSnapshot: (...args: unknown[]) => mocks.removeStagedSnapshot(...(args as [])),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const stateProxy = () => ({
    ...mocks.storeState,
    setSelectedFile: mocks.setSelectedFile,
    setActiveView: mocks.setActiveView,
    bumpDataVersion: mocks.bumpDataVersion,
  })
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: ReturnType<typeof stateProxy>) => unknown) => selector(stateProxy()),
      { getState: stateProxy },
    ),
  }
})

const SAMPLE_DRAFT: ChapterDraft = {
  id: "draft_acp_1",
  chapterName: "第4章",
  content: "# 第四章 夜雨\n\n林川站在屋檐下听雨。",
  createdAt: 1_700_000_000_000,
  status: "draft",
}

beforeEach(() => {
  mocks.listChapterDrafts.mockReset()
  mocks.listChapterDrafts.mockResolvedValue([SAMPLE_DRAFT])
  mocks.listStagedSnapshots.mockReset()
  mocks.listStagedSnapshots.mockResolvedValue([])
  mocks.removeStagedSnapshot.mockReset()
  mocks.removeStagedSnapshot.mockResolvedValue(true)
  mocks.resolveChapterDraftAdoptionTarget.mockReset()
  mocks.resolveChapterDraftAdoptionTarget.mockResolvedValue("C:/books/demo/wiki/chapters/第4章.md")
  mocks.fileExists.mockReset()
  mocks.fileExists.mockResolvedValue(false)
  mocks.setSelectedFile.mockReset()
  mocks.setActiveView.mockReset()
  mocks.bumpDataVersion.mockReset()
  mocks.runMechanicalGateForMcp.mockReset()

  const innerAccept = vi.fn(async (_path: string) => {})
  mocks.createMainControlAcceptSeam.mockReset()
  mocks.createMainControlAcceptSeam.mockReturnValue(innerAccept)
  mocks.acceptDraftAndIngest.mockReset()
  mocks.acceptDraftAndIngest.mockImplementation(
    async (input: { formalChapterPath: string; accept: (path: string) => Promise<void> }) => {
      await input.accept(input.formalChapterPath)
      return {
        formalChapterPath: input.formalChapterPath,
        ingest: "ok" as const,
      }
    },
  )
})

afterEach(() => {
  cleanup()
})

describe("AntigravityAcpDraftDrawer", () => {
  it("returns null when closed and triggers zero draft listing I/O", () => {
    render(
      <AntigravityAcpDraftDrawer
        open={false}
        onClose={vi.fn()}
        projectPath="C:/books/demo"
        selectedFile="C:/books/demo/wiki/chapters/ch01.md"
      />,
    )

    expect(screen.queryByTestId("acp-draft-drawer")).toBeNull()
    expect(mocks.listChapterDrafts).not.toHaveBeenCalled()
  })

  it("enforces two-step adoption via acceptDraftAndIngest + createMainControlAcceptSeam(confirmed:true) and keeps activeView on antigravityAcp", async () => {
    const onClose = vi.fn()
    const onOpenMainControlDrafts = vi.fn()
    const onAdopted = vi.fn()

    render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={onClose}
        projectPath="C:/books/demo"
        selectedFile="C:/books/demo/wiki/chapters/ch01.md"
        onOpenMainControlDrafts={onOpenMainControlDrafts}
        onAdopted={onAdopted}
      />,
    )

    expect(screen.getByTestId("acp-draft-drawer")).toBeInTheDocument()
    const adoptStep1Btn = await screen.findByTestId("chapter-draft-adopt-draft_acp_1")

    // Step 1: clicking Adopt ONLY opens confirmation panel — zero write/accept calls
    fireEvent.click(adoptStep1Btn)
    expect(await screen.findByTestId("chapter-draft-confirm")).toBeInTheDocument()
    expect(mocks.acceptDraftAndIngest).not.toHaveBeenCalled()
    expect(mocks.createMainControlAcceptSeam).not.toHaveBeenCalled()

    // Step 2: clicking Confirm Adopt invokes acceptDraftAndIngest + createMainControlAcceptSeam({ confirmed: true })
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => {
      expect(mocks.acceptDraftAndIngest).toHaveBeenCalledTimes(1)
    })
    expect(mocks.createMainControlAcceptSeam).toHaveBeenCalledWith({
      projectPath: "C:/books/demo",
      draftId: "draft_acp_1",
      confirmed: true,
      expectedDraftContent: SAMPLE_DRAFT.content,
    })
    expect(mocks.acceptDraftAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/books/demo",
        formalChapterPath: "C:/books/demo/wiki/chapters/第4章.md",
        draftId: "draft_acp_1",
        chapterName: "第4章",
        chapterNumber: 4,
      }),
    )

    // Keeps activeView on antigravityAcp (never calls setActiveView), syncs selectedFile & dataVersion
    await waitFor(() => {
      expect(mocks.setSelectedFile).toHaveBeenCalledWith("C:/books/demo/wiki/chapters/第4章.md")
    })
    expect(mocks.bumpDataVersion).toHaveBeenCalled()
    expect(onAdopted).toHaveBeenCalledWith("C:/books/demo/wiki/chapters/第4章.md")
    expect(mocks.setActiveView).not.toHaveBeenCalled()

    // Header actions & accessibility label (REV2-LOW-02)
    const openMainControlBtn = screen.getByTestId("acp-draft-drawer-open-main-control")
    expect(openMainControlBtn).toHaveAttribute("aria-label")
    expect(openMainControlBtn.getAttribute("aria-label")).toBe(openMainControlBtn.getAttribute("title"))
    fireEvent.click(openMainControlBtn)
    expect(onOpenMainControlDrafts).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("acp-draft-drawer-close"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("renders ChapterDraftIngestGuidance on skipped-no-model, forwards recovery callbacks, and degrades when omitted", async () => {
    const onOpenExtractSettings = vi.fn()
    const onOpenSnapshotIngest = vi.fn()
    mocks.acceptDraftAndIngest.mockImplementationOnce(
      async (input: { formalChapterPath: string; accept: (path: string) => Promise<void> }) => {
        await input.accept(input.formalChapterPath)
        return {
          formalChapterPath: input.formalChapterPath,
          ingest: "skipped-no-model" as const,
        }
      },
    )

    const { rerender } = render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo"
        selectedFile="C:/books/demo/wiki/chapters/ch01.md"
        onOpenExtractSettings={onOpenExtractSettings}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )

    expect(screen.queryByTestId("chapter-draft-ingest-guidance")).toBeNull()
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-draft_acp_1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))

    expect(await screen.findByTestId("chapter-draft-ingest-guidance")).toBeInTheDocument()
    const settingsBtn = screen.getByTestId("chapter-draft-open-extract-settings")
    const ingestBtn = screen.getByTestId("chapter-draft-open-snapshot-ingest")
    expect(settingsBtn).toHaveAttribute("id", "chapter-draft-open-extract-settings")
    expect(ingestBtn).toHaveAttribute("id", "chapter-draft-open-snapshot-ingest")

    fireEvent.click(settingsBtn)
    fireEvent.click(ingestBtn)
    expect(onOpenExtractSettings).toHaveBeenCalledTimes(1)
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)
    expect(mocks.setActiveView).not.toHaveBeenCalled()

    // Degrades cleanly when optional callbacks are omitted
    mocks.acceptDraftAndIngest.mockImplementationOnce(
      async (input: { formalChapterPath: string; accept: (path: string) => Promise<void> }) => {
        await input.accept(input.formalChapterPath)
        return {
          formalChapterPath: input.formalChapterPath,
          ingest: "skipped-no-model" as const,
        }
      },
    )
    rerender(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo-2"
        selectedFile={null}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-draft_acp_1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    expect(await screen.findByTestId("chapter-draft-ingest-guidance")).toBeInTheDocument()
    expect(screen.queryByTestId("chapter-draft-open-extract-settings")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-open-snapshot-ingest")).toBeNull()
  })

  it("runs zero-LLM instant mechanical gate on explicit click and pre-fills surgical fix prompt (never auto-sends)", async () => {
    const onPrefillFixPrompt = vi.fn()
    mocks.runMechanicalGateForMcp.mockResolvedValueOnce({
      detailLevel: "compact",
      verdict: "FAIL",
      summary: {
        p0ErrorCount: 1,
        p0WarningCount: 0,
        p1ErrorCount: 0,
        p1WarningCount: 1,
        totalIssues: 2,
      },
      metricsSummary: { slopClassification: "moderate", charCount: 2800 },
      issues: [
        {
          priority: "P0",
          gate: "continuity",
          severity: "error",
          message: "林川在第 4 章出现时间线倒流",
          suggestion: "调整为亥时之后",
        },
      ],
      pinpointHits: [
        { line: 12, term: "不禁", tier: "soft", suggestion: "改用具体动作描写" },
      ],
    })

    render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo"
        selectedFile="C:/books/demo/wiki/chapters/ch01.md"
        onPrefillFixPrompt={onPrefillFixPrompt}
      />,
    )

    // Gate never runs automatically on mount
    expect(mocks.runMechanicalGateForMcp).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    await waitFor(() => {
      expect(mocks.runMechanicalGateForMcp).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: "C:/books/demo",
          text: SAMPLE_DRAFT.content,
          chapterNumber: 4,
          detailLevel: "compact",
        }),
      )
    })

    const resultBox = await screen.findByTestId("acp-draft-drawer-gate-result")
    expect(resultBox).toHaveTextContent("FAIL")
    expect(resultBox).toHaveTextContent("P0: 1E/0W")

    const prefillBtn = screen.getByTestId("acp-draft-drawer-prefill-fix-btn")
    fireEvent.click(prefillBtn)
    expect(onPrefillFixPrompt).toHaveBeenCalledTimes(1)
    const prompt = onPrefillFixPrompt.mock.calls[0]![0] as string
    expect(prompt).toContain("draft_acp_1")
    expect(prompt).toContain("draft.patch")
    expect(prompt).toContain("gate.check_mechanical")
    expect(prompt).not.toContain("draft.accept")
  })

  it("lists staged snapshots from .novel/staging/snapshots/ and supports 1-click preview & dismiss", async () => {
    const onPreviewStagedSnapshot = vi.fn()
    mocks.listStagedSnapshots.mockResolvedValueOnce([
      {
        chapterNumber: 4,
        path: "C:/books/demo/.novel/staging/snapshots/ch-4.json",
        stagedAt: "2026-12-24T00:00:00Z",
        sha256: "abc123",
        summaryPreview: "林川于雨夜抵达北城驿站",
        rawSnapshotJson: JSON.stringify(
          { chapterNumber: 4, summary: "林川于雨夜抵达北城驿站" },
          null,
          2,
        ),
      },
    ])

    render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo"
        selectedFile="C:/books/demo/wiki/chapters/ch01.md"
        onPreviewStagedSnapshot={onPreviewStagedSnapshot}
      />,
    )

    expect(await screen.findByTestId("acp-draft-drawer-staged-snapshots")).toBeInTheDocument()
    expect(screen.getByTestId("acp-staged-snapshot-ch-4")).toHaveTextContent(
      "林川于雨夜抵达北城驿站",
    )

    fireEvent.click(screen.getByTestId("acp-staged-snapshot-preview-4"))
    expect(onPreviewStagedSnapshot).toHaveBeenCalledWith(
      expect.stringContaining("林川于雨夜抵达北城驿站"),
      4,
    )

    fireEvent.click(screen.getByTestId("acp-staged-snapshot-dismiss-4"))
    await waitFor(() => {
      expect(mocks.removeStagedSnapshot).toHaveBeenCalledWith("C:/books/demo", 4)
    })
    await waitFor(() => {
      expect(screen.queryByTestId("acp-draft-drawer-staged-snapshots")).toBeNull()
    })
  })

  it("handles mechanical gate empty-draft error, rejection error, and pass/warning/fail verdict badges", async () => {
    mocks.listChapterDrafts.mockResolvedValue([
      { ...SAMPLE_DRAFT, id: "saved_only", status: "saved" },
    ])

    const { rerender } = render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo"
        selectedFile={null}
      />,
    )

    await waitFor(() => {
      expect(mocks.listChapterDrafts).toHaveBeenCalled()
    })

    // 1) 无 pending 草稿 -> 展示错误提示且不调用门控
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    expect(await screen.findByTestId("acp-draft-drawer-gate-error")).toBeInTheDocument()
    expect(mocks.runMechanicalGateForMcp).not.toHaveBeenCalled()

    // 2) listChapterDrafts 抛错 -> 捕获并展示错误
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("draft io failure"))
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    expect(await screen.findByTestId("acp-draft-drawer-gate-error")).toHaveTextContent("draft io failure")

    // 3) 依次覆盖 fail / warning / pass 三个小写 verdict 徽标分支（含无 issues 列表）
    mocks.listChapterDrafts.mockResolvedValue([SAMPLE_DRAFT])
    for (const verdict of ["fail", "warning", "pass"] as const) {
      mocks.runMechanicalGateForMcp.mockResolvedValueOnce({
        detailLevel: "compact",
        verdict,
        summary: {
          p0ErrorCount: verdict === "fail" ? 1 : 0,
          p0WarningCount: verdict === "warning" ? 1 : 0,
          p1ErrorCount: 0,
          p1WarningCount: 0,
          totalIssues: 0,
        },
        metricsSummary: { slopClassification: "clean", charCount: 1200 },
        issues: [],
        pinpointHits: [],
      })
      fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
      await waitFor(() => {
        expect(screen.getByTestId("acp-draft-drawer-gate-result")).toHaveTextContent(verdict)
      })
    }

    // 切换项目路径重置 zeroKeyAdopted，并验证 zero-key 记忆闭环横幅的预填与关闭动作
    const onPrefillFixPrompt = vi.fn()
    mocks.listChapterDrafts.mockResolvedValue([SAMPLE_DRAFT])
    mocks.acceptDraftAndIngest.mockImplementationOnce(
      async (input: { formalChapterPath: string; accept: (path: string) => Promise<void> }) => {
        await input.accept(input.formalChapterPath)
        return {
          formalChapterPath: input.formalChapterPath,
          ingest: "skipped-no-model" as const,
        }
      },
    )
    rerender(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo-zero-key"
        selectedFile={null}
        onPrefillFixPrompt={onPrefillFixPrompt}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-draft_acp_1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))

    const banner = await screen.findByTestId("acp-draft-drawer-zero-key-memory-closure")
    expect(banner).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("acp-draft-drawer-zero-key-snapshot-btn"))
    expect(onPrefillFixPrompt).toHaveBeenCalledWith(
      expect.stringContaining("C:/books/demo/wiki/chapters/第4章.md"),
    )
    // 点横幅右上角关闭按钮销毁横幅
    const closeBannerBtn = banner.querySelector("button[aria-label]") as HTMLButtonElement
    fireEvent.click(closeBannerBtn)
    expect(screen.queryByTestId("acp-draft-drawer-zero-key-memory-closure")).toBeNull()
  })

  it("releases adoption coordinator lease when inner accept seam rejects", async () => {
    mocks.createMainControlAcceptSeam.mockReturnValueOnce(
      vi.fn(async () => {
        throw new Error("atomic write denied")
      }),
    )

    render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo-err"
        selectedFile={null}
      />,
    )

    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-draft_acp_1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => {
      expect(mocks.acceptDraftAndIngest).toHaveBeenCalledTimes(1)
    })
    // 租约已释放，再次采纳可正常完成
    mocks.createMainControlAcceptSeam.mockReturnValueOnce(vi.fn(async () => {}))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    await waitFor(() => {
      expect(mocks.setSelectedFile).toHaveBeenCalledWith("C:/books/demo/wiki/chapters/第4章.md")
    })
  })

  it("sorts multiple pending drafts by createdAt (including missing timestamps) before running mechanical gate", async () => {
    const older: ChapterDraft = { ...SAMPLE_DRAFT, id: "d_old", createdAt: undefined as unknown as number, content: "旧稿内容" }
    const newer: ChapterDraft = { ...SAMPLE_DRAFT, id: "d_new", createdAt: 2_000_000_000_000, content: "最新稿内容" }
    const middle: ChapterDraft = { ...SAMPLE_DRAFT, id: "d_mid", createdAt: undefined as unknown as number, content: "中稿内容" }
    mocks.listChapterDrafts.mockResolvedValue([older, newer, middle])
    mocks.runMechanicalGateForMcp.mockResolvedValueOnce({
      detailLevel: "compact",
      verdict: "pass",
      summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0, totalIssues: 0 },
      metricsSummary: { slopClassification: "clean", charCount: 100 },
      issues: [],
      pinpointHits: [],
    })

    render(
      <AntigravityAcpDraftDrawer
        open={true}
        onClose={vi.fn()}
        projectPath="C:/books/demo-sort"
        selectedFile={null}
      />,
    )
    fireEvent.click(screen.getByTestId("acp-draft-drawer-run-gate-btn"))
    await waitFor(() => {
      expect(mocks.runMechanicalGateForMcp).toHaveBeenCalledWith(
        expect.objectContaining({ text: "最新稿内容" }),
      )
    })
  })
})
