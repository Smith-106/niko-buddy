// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => {
  const state: Record<string, unknown> = {}
  return {
    state,
    t: vi.fn((key: string) => key),
    readFile: vi.fn(),
    resolveDefaultModel: vi.fn(() => ({ provider: "openai", apiKey: "k", model: "m" })),
    hasUsableLlm: vi.fn(() => true),
    searchWiki: vi.fn(async () => []),
    runFactCheck: vi.fn(async () => ({ checkedChapterCount: 0, results: [] })),
    analyzeForeshadowingDebt: vi.fn(() => ({ items: [], summary: { overdue: 0, active: 0, resolved: 0 } })),
    listSnapshots: vi.fn(async () => []),
    loadSnapshot: vi.fn(async () => null),
    loadForeshadowingTracker: vi.fn(async () => ({ items: [] })),
    loadNovelSessionStatus: vi.fn(async () => null),
    subscribeStatusJson: vi.fn(),
    loadEmotionLedger: vi.fn(async () => ({ entries: [] })),
    getTopEmotionalDebt: vi.fn(() => []),
    streamChatManaged: vi.fn(),
    loadDashboardIssueState: vi.fn(),
    saveDashboardIssueState: vi.fn(async () => {}),
    findChapterSelectionByEvidence: vi.fn(),
    buildDashboardRewriteMessages: vi.fn(() => [{ role: "user", content: "rewrite" }]),
    buildFactCheckInsertMessages: vi.fn(() => [{ role: "user", content: "insert" }]),
    parseFactCheckInsertPlan: vi.fn(),
    applyDashboardRewriteToMarkdown: vi.fn(() => "rewritten-md"),
    restoreDashboardRewriteInMarkdown: vi.fn(() => "restored-md"),
    runLockedChapterRewrite: vi.fn(),
    isAllowedFindingTargetPath: vi.fn(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: unknown) => unknown) => selector(mocks.state),
      { getState: () => mocks.state },
    ),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
  }
})

vi.mock("@/lib/novel/tools", () => ({
  resolveDefaultModel: mocks.resolveDefaultModel,
}))

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: mocks.hasUsableLlm,
}))

vi.mock("@/lib/search", () => ({
  searchWiki: mocks.searchWiki,
}))

vi.mock("@/lib/novel/chapter", () => ({
  listSnapshots: mocks.listSnapshots,
  loadSnapshot: mocks.loadSnapshot,
}))

vi.mock("@/lib/novel/character", () => ({
  loadEmotionLedger: mocks.loadEmotionLedger,
  getTopEmotionalDebt: mocks.getTopEmotionalDebt,
}))

vi.mock("@/lib/novel/control-plane", () => ({
  loadNovelSessionStatus: mocks.loadNovelSessionStatus,
  saveNovelSessionStatus: vi.fn(async () => {}),
  updateChaseDebtStatus: vi.fn((s: unknown) => s),
  subscribeStatusJson: mocks.subscribeStatusJson,
}))

vi.mock("@/lib/novel/memory", () => ({
  runFactCheck: mocks.runFactCheck,
  analyzeForeshadowingDebt: mocks.analyzeForeshadowingDebt,
  loadForeshadowingTracker: mocks.loadForeshadowingTracker,
}))

vi.mock("@/lib/llm-stream", () => ({
  streamChatManaged: mocks.streamChatManaged,
}))

vi.mock("@/lib/dashboard-issue-actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dashboard-issue-actions")>()
  return {
    ...actual,
    loadDashboardIssueState: mocks.loadDashboardIssueState,
    saveDashboardIssueState: mocks.saveDashboardIssueState,
    findChapterSelectionByEvidence: mocks.findChapterSelectionByEvidence,
    buildDashboardRewriteMessages: mocks.buildDashboardRewriteMessages,
    buildFactCheckInsertMessages: mocks.buildFactCheckInsertMessages,
    parseFactCheckInsertPlan: mocks.parseFactCheckInsertPlan,
    applyDashboardRewriteToMarkdown: mocks.applyDashboardRewriteToMarkdown,
    restoreDashboardRewriteInMarkdown: mocks.restoreDashboardRewriteInMarkdown,
  }
})

vi.mock("@/components/review/review-rewrite-io", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/review/review-rewrite-io")>()
  return {
    ...actual,
    runLockedChapterRewrite: mocks.runLockedChapterRewrite,
    isAllowedFindingTargetPath: (...args: [string, string]) =>
      mocks.isAllowedFindingTargetPath(...args),
  }
})

vi.mock("./debt-board-view", () => ({
  DebtBoardView: () => <div data-testid="mock-debt-board" />,
}))

vi.mock("./doctor-panel", () => ({
  DoctorPanel: () => <div data-testid="mock-doctor-panel" />,
}))

vi.mock("@/components/novel/text-transform-preview-dialog", () => ({
  TextTransformPreviewDialog: ({
    open,
    onApply,
    onSecondaryAction,
    onClose,
  }: {
    open: boolean
    onApply: () => void
    onSecondaryAction?: () => void
    onClose: () => void
  }) =>
    open ? (
      <div data-testid="mock-rewrite-dialog">
        <button type="button" data-testid="mock-dialog-apply" onClick={onApply}>
          apply
        </button>
        <button type="button" data-testid="mock-dialog-regen" onClick={onSecondaryAction}>
          regen
        </button>
        <button type="button" data-testid="mock-dialog-close" onClick={onClose}>
          close
        </button>
      </div>
    ) : null,
}))

import { buildDashboardIssueId } from "@/lib/dashboard-issue-actions"
import { DashboardView } from "./dashboard-view"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("DashboardView ratchet w2", () => {
  const chapterPath = "E:/Novel/wiki/chapters/ch01.md"
  const reviewItem = {
    type: "continuity",
    severity: "high" as const,
    message: "时间线矛盾",
    evidence: "清晨出发",
    suggestion: "改为傍晚",
  }
  const issueId = buildDashboardIssueId([
    "review",
    chapterPath,
    reviewItem.type,
    reviewItem.message,
    reviewItem.evidence,
  ])

  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    mocks.state.project = { id: "p1", name: "Novel", path: "E:/Novel" }
    mocks.state.dataVersion = 1
    mocks.state.llmConfig = { provider: "openai", apiKey: "k", model: "m" }
    mocks.state.selectedFile = null
    mocks.state.reviewRun = {
      running: false,
      filePath: chapterPath,
      results: [reviewItem],
    }
    mocks.state.lintRun = null
    mocks.state.setSelectedFile = vi.fn()
    mocks.state.setFileContent = vi.fn()
    mocks.state.setActiveView = vi.fn()
    mocks.state.setPendingEditorHighlight = vi.fn()
    mocks.state.bumpDataVersion = vi.fn()

    mocks.subscribeStatusJson.mockResolvedValue(() => {})
    mocks.loadDashboardIssueState.mockResolvedValue({ ignored: {}, rewrites: {} })
    mocks.readFile.mockResolvedValue("清晨出发前往北境。")
    mocks.isAllowedFindingTargetPath.mockReturnValue(true)
    mocks.findChapterSelectionByEvidence.mockReturnValue({
      evidence: "清晨出发",
      selection: { start: 0, end: 4, text: "清晨出发" },
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("handles subscribeStatusJson rejection (L387-388) and disallowed viewRewrite targetPath (L640-645)", async () => {
    mocks.subscribeStatusJson.mockRejectedValueOnce(new Error("watch denied"))
    mocks.loadDashboardIssueState.mockResolvedValueOnce({
      ignored: {},
      rewrites: {
        [issueId]: {
          itemId: issueId,
          targetPath: "E:/Outside/secret.md",
          evidence: "清晨出发",
          originalText: "清晨出发",
          replacementText: "傍晚出发",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    })
    mocks.isAllowedFindingTargetPath.mockImplementation((_pp: string, target: string) =>
      target.startsWith("E:/Novel/wiki/chapters/"),
    )

    render(<DashboardView />)

    const viewBtn = await screen.findByText("dashboard.actions.viewRewrite")
    fireEvent.click(viewBtn)

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("review.rewriteReadTargetFailed")
    })
  })

  it("covers runAiRewrite cancellation during resolveTarget (L434), onToken/onDone/onError/catch (L467, L475, L492, L502), and disallowed path in resolved (L442)", async () => {
    // 1. Disallowed path returned inside resolved (allowed during resolveTarget loop, then rejected on second check -> L442#0)
    mocks.isAllowedFindingTargetPath
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
    {
      const { unmount } = render(<DashboardView />)
      fireEvent.click(await screen.findByText("dashboard.actions.aiRewrite"))
      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent("review.rewriteReadTargetFailed")
      })
      unmount()
    }

    mocks.isAllowedFindingTargetPath.mockReturnValue(true)

    // 2. Cancelled while resolveTarget (readFile) is pending -> L434
    {
      const readDef = deferred<string>()
      mocks.readFile.mockReturnValueOnce(readDef.promise)
      const { unmount } = render(<DashboardView />)
      fireEvent.click(await screen.findByText("dashboard.actions.aiRewrite"))
      unmount()
      await act(async () => {
        readDef.resolve("清晨出发前往北境。")
        await Promise.resolve()
      })
      expect(mocks.streamChatManaged).not.toHaveBeenCalled()
    }

    // 3. Cancelled during streamChatManaged -> onToken (L467), onDone (L475), onError (L492) all bail
    {
      const streamDef = deferred<void>()
      let cbsRef: {
        onToken?: (t: string) => void
        onDone?: () => void
        onError?: (e: Error) => void
      } = {}
      mocks.streamChatManaged.mockImplementationOnce(
        async (_cfg: unknown, _msgs: unknown, cbs: typeof cbsRef) => {
          cbsRef = cbs
          await streamDef.promise
        },
      )
      const { unmount } = render(<DashboardView />)
      fireEvent.click(await screen.findByText("dashboard.actions.aiRewrite"))
      await waitFor(() => {
        expect(mocks.streamChatManaged).toHaveBeenCalledTimes(1)
      })
      unmount()
      act(() => {
        cbsRef.onToken?.("傍晚出发")
        cbsRef.onDone?.()
        cbsRef.onError?.(new Error("late err"))
      })
      await act(async () => {
        streamDef.resolve()
        await Promise.resolve()
      })
    }

    // 4. Cancelled when streamChatManaged throws -> catch path L502
    {
      const streamDef = deferred<void>()
      mocks.streamChatManaged.mockReturnValueOnce(streamDef.promise)
      const { unmount } = render(<DashboardView />)
      fireEvent.click(await screen.findByText("dashboard.actions.aiRewrite"))
      await waitFor(() => {
        expect(mocks.streamChatManaged).toHaveBeenCalledTimes(2)
      })
      unmount()
      await act(async () => {
        streamDef.reject(new Error("stream boom"))
        await Promise.resolve()
      })
    }
  })

  it("covers write lock contention (L426, L557, L605) and cancellation during apply/restore (L588, L619, L634)", async () => {
    const secondItem = {
      type: "pacing",
      severity: "medium" as const,
      message: "节奏偏慢",
      evidence: "清晨出发",
      suggestion: "提速",
    }
    const secondId = buildDashboardIssueId([
      "review",
      chapterPath,
      secondItem.type,
      secondItem.message,
      secondItem.evidence,
    ])
    mocks.state.reviewRun = {
      running: false,
      filePath: chapterPath,
      results: [reviewItem, secondItem],
    }
    mocks.loadDashboardIssueState.mockResolvedValue({
      ignored: {},
      rewrites: {
        [issueId]: {
          itemId: issueId,
          targetPath: chapterPath,
          evidence: "清晨出发",
          originalText: "清晨出发",
          replacementText: "傍晚出发",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        [secondId]: {
          itemId: secondId,
          targetPath: chapterPath,
          evidence: "清晨出发",
          originalText: "清晨出发",
          replacementText: "午后出发",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    })

    // 1. Start restore on item1 (holds write lock), while in-flight:
    //    - click aiRewrite on item2 -> hits L426 (if (isWriteInFlight()) return)
    //    - click restore on item2 -> hits L605 (if (!lock) return)
    //    - unmount before restore settles -> hits L619 & L634#1
    {
      const rewriteDef = deferred<{ ok: true; markdown: string; data: undefined }>()
      mocks.runLockedChapterRewrite.mockReturnValueOnce(rewriteDef.promise)
      const { unmount } = render(<DashboardView />)

      const restoreBtns = await screen.findAllByText("dashboard.actions.restore")
      const aiBtns = screen.getAllByText("dashboard.actions.aiRewrite")
      fireEvent.click(restoreBtns[0])
      fireEvent.click(aiBtns[1])
      fireEvent.click(restoreBtns[1])

      expect(mocks.streamChatManaged).not.toHaveBeenCalled()
      expect(mocks.runLockedChapterRewrite).toHaveBeenCalledTimes(1)

      unmount()
      await act(async () => {
        rewriteDef.resolve({ ok: true, markdown: "restored", data: undefined })
        await Promise.resolve()
      })
    }

    // 2. Apply rewrite: unmount while persistIssueState is pending -> hits L588
    {
      mocks.streamChatManaged.mockImplementationOnce(
        async (_cfg: unknown, _msgs: unknown, cbs: { onToken?: (t: string) => void; onDone?: () => void }) => {
          cbs.onToken?.("傍晚出发")
          cbs.onDone?.()
        },
      )
      mocks.runLockedChapterRewrite.mockResolvedValueOnce({
        ok: true,
        markdown: "傍晚出发前往北境。",
        data: undefined,
      })
      const saveDef = deferred<void>()
      mocks.saveDashboardIssueState.mockReturnValueOnce(saveDef.promise)

      const { unmount } = render(<DashboardView />)
      const aiBtns = await screen.findAllByText("dashboard.actions.aiRewrite")
      fireEvent.click(aiBtns[0])
      const applyBtn = await screen.findByTestId("mock-dialog-apply")
      fireEvent.click(applyBtn)

      await waitFor(() => {
        expect(mocks.saveDashboardIssueState).toHaveBeenCalledTimes(1)
      })
      unmount()
      await act(async () => {
        saveDef.resolve()
        await Promise.resolve()
      })
    }
  })
})
