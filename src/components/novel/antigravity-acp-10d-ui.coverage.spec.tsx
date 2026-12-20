// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AcpPendingPermission } from "@/lib/antigravity-acp-client"
import { STEWARD_NAVIGATE_EVENT } from "@/lib/mcp/steward-bridge"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"

const mockListChapterDrafts = vi.fn()
const mockLoadNovelSessionStatus = vi.fn()
const mockRunMechanicalGateForMcp = vi.fn()
const mockRunStewardBridgeRequest = vi.fn()
const mockCreateSession = vi.fn()
const mockLoadSession = vi.fn()
const mockSwitchSlot = vi.fn()

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockListChapterDrafts(...args),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (...args: unknown[]) => mockLoadNovelSessionStatus(...args),
  }
})

vi.mock("@/lib/mcp/mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: (...args: unknown[]) => mockRunMechanicalGateForMcp(...args),
  }
})

vi.mock("@/lib/mcp/steward-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/steward-bridge")>()
  return {
    ...actual,
    runStewardBridgeRequest: (...args: unknown[]) => mockRunStewardBridgeRequest(...args),
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    createAntigravityAcpSession: (...args: unknown[]) => mockCreateSession(...args),
    loadAntigravityAcpSession: (...args: unknown[]) => mockLoadSession(...args),
    switchAntigravityAcpSlot: (...args: unknown[]) => mockSwitchSlot(...args),
  }
})

import {
  runHandOffArchitectToWriterAction,
  runHandOffReviewerToWriterAction,
  runHandOffToReviewerAction,
  runPrepareParallelAuditAction,
} from "./antigravity-acp-handoff-actions"
import {
  AcpPermissionApprovalList,
  AcpPermissionHighRiskAlert,
} from "./antigravity-acp-permission-alert"
import {
  AcpDraftDrawerReviewScorecard,
  computeMedianSixDimScore,
  resolveReviewScorecardSnapshot,
} from "./antigravity-acp-review-scorecard"
import { AcpStewardReceiptStrip } from "./antigravity-acp-steward-strip"
import { MainControlZeroKeyStewardBar } from "./main-control-zero-key-steward-bar"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  useAntigravityAcpStore.getState().reset()
  useWikiStore.setState({
    project: { path: "C:/book", name: "book" } as never,
    activeView: "antigravityAcp" as never,
    selectedFile: null,
  })
})

describe("antigravity-acp-handoff-actions full coverage", () => {
  function makeActionDeps(overrides: Record<string, unknown> = {}) {
    const focus = vi.fn()
    return {
      connected: true,
      busy: false,
      reviewerPrompting: false,
      writerPrompting: false,
      workspacePath: "C:/book",
      projectPath: "C:/book",
      chapterNextChapter: 4,
      statusHttpMcpEnabled: true,
      supportsLoadSession: true,
      enableHttpMcp: true,
      allowFullLegacy: true,
      extraMcpServers: [{ name: "weknora", transport: "http" as const, url: "http://127.0.0.1:8090", readOnly: true }],
      language: "zh-CN",
      mountedRef: { current: true },
      promptInputRef: { current: { focus } as unknown as HTMLTextAreaElement },
      fetchMcpStatus: vi.fn().mockResolvedValue({ enabled: true, port: 45871 }),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot: vi.fn(),
      setAuthRequired: vi.fn(),
      setBusy: vi.fn(),
      setError: vi.fn(),
      setMcpStatus: vi.fn(),
      setSlotComposerText: vi.fn(),
      t: tStub,
      ...overrides,
    }
  }

  it("covers runHandOffToReviewerAction guard, reuse, stale lossless load, fallback create, and auth error", async () => {
    const d0 = makeActionDeps({ connected: false })
    expect(await runHandOffToReviewerAction(d0)).toBe(false)

    const dEmpty = makeActionDeps({ workspacePath: "  " })
    expect(await runHandOffToReviewerAction(dEmpty)).toBe(false)
    expect(dEmpty.setError).toHaveBeenCalled()

    // Reuse existing reviewer session
    useAntigravityAcpStore.setState((s) => ({
      activeSlot: "writer",
      slots: {
        ...s.slots,
        reviewer: { ...s.slots.reviewer, sessionId: "rev-12345678", localMcpStale: false, attachedLocalMcp: true },
      },
    }))
    mockListChapterDrafts.mockRejectedValueOnce(new Error("read failed"))
    mockSwitchSlot.mockResolvedValueOnce({ connected: true, activeSlot: "reviewer" })
    const dReuse = makeActionDeps()
    expect(await runHandOffToReviewerAction(dReuse)).toBe(true)
    expect(dReuse.applyStatusSnapshot).toHaveBeenCalled()
    expect(dReuse.setSlotComposerText).toHaveBeenCalledWith("reviewer", expect.any(String))

    // Stale reviewer: lossless load fails -> create fallback
    useAntigravityAcpStore.setState((s) => ({
      slots: {
        ...s.slots,
        reviewer: { ...s.slots.reviewer, sessionId: "rev-stale", localMcpStale: true, attachedLocalMcp: false },
      },
    }))
    mockListChapterDrafts.mockResolvedValueOnce([])
    mockLoadSession.mockRejectedValueOnce(new Error("expired"))
    mockCreateSession.mockResolvedValueOnce({ sessionId: "rev-new-1234", attachedLocalMcp: false })
    const dFallback = makeActionDeps()
    expect(await runHandOffToReviewerAction(dFallback)).toBe(true)
    expect(dFallback.clearSavedDraftsForSlot).toHaveBeenCalled()

    // Stale reviewer: lossless load succeeds
    mockListChapterDrafts.mockResolvedValueOnce([])
    mockLoadSession.mockResolvedValueOnce({ sessionId: "rev-loaded-1", attachedLocalMcp: true })
    const dLossless = makeActionDeps({ extraMcpServers: undefined })
    expect(await runHandOffToReviewerAction(dLossless)).toBe(true)
    expect(dLossless.applySessionCreated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "rev-loaded-1" }),
      expect.any(String),
      "reviewer",
      { preserveTranscript: true },
    )

    // Auth error catch
    mockListChapterDrafts.mockResolvedValueOnce([])
    mockLoadSession.mockRejectedValueOnce(new Error("expired"))
    mockCreateSession.mockRejectedValueOnce(new Error("auth required: please login"))
    const dErr = makeActionDeps({ extraMcpServers: undefined })
    expect(await runHandOffToReviewerAction(dErr)).toBe(false)
    expect(dErr.setAuthRequired).toHaveBeenCalledWith(true)
  })

  it("covers runHandOffReviewerToWriterAction, runHandOffArchitectToWriterAction, and runPrepareParallelAuditAction", async () => {
    // Guard checks
    await runHandOffReviewerToWriterAction(makeActionDeps({ connected: false }))
    const emptyRev = makeActionDeps({ workspacePath: "" })
    await runHandOffReviewerToWriterAction(emptyRev)
    expect(emptyRev.setError).toHaveBeenCalled()

    await runHandOffArchitectToWriterAction(makeActionDeps({ busy: true }))
    const emptyArch = makeActionDeps({ workspacePath: "" })
    await runHandOffArchitectToWriterAction(emptyArch)
    expect(emptyArch.setError).toHaveBeenCalled()

    // Writer stale with full-legacy + extraMcpServers -> lossless load success
    useAntigravityAcpStore.setState((s) => ({
      activeSlot: "reviewer",
      slots: {
        ...s.slots,
        writer: {
          ...s.slots.writer,
          sessionId: "w-stale-1",
          localMcpStale: true,
          mcpProfile: "full-legacy",
          transcript: [],
        },
        reviewer: {
          ...s.slots.reviewer,
          sessionId: "rev-ok",
          localMcpStale: false,
          transcript: [{ id: "r1", role: "assistant", text: "Fix P0", createdAt: 1 }],
        },
        architect: {
          ...s.slots.architect,
          sessionId: "arch-stale",
          localMcpStale: true,
          transcript: [{ id: "a1", role: "assistant", text: "Check foreshadowing", createdAt: 2 }],
        },
      },
    }))
    mockListChapterDrafts.mockResolvedValue([{ id: "d-1", chapterName: "ch04.md", status: "ready", createdAt: 10 }])
    mockLoadSession.mockResolvedValue({ sessionId: "w-loaded", attachedLocalMcp: true })
    const dRevToW = makeActionDeps()
    await runHandOffReviewerToWriterAction(dRevToW)
    expect(dRevToW.setSlotComposerText).toHaveBeenCalledWith("writer", expect.stringContaining("Check foreshadowing"))

    // Architect -> Writer with writer reuse + auth error branch
    useAntigravityAcpStore.setState((s) => ({
      slots: {
        ...s.slots,
        writer: { ...s.slots.writer, sessionId: "w-ok-1234", localMcpStale: false, attachedLocalMcp: true },
      },
    }))
    mockSwitchSlot.mockResolvedValue({ connected: true, activeSlot: "writer" })
    const dArchToW = makeActionDeps()
    await runHandOffArchitectToWriterAction(dArchToW)
    expect(dArchToW.setSlotComposerText).toHaveBeenCalledWith("writer", expect.any(String))

    mockSwitchSlot.mockRejectedValueOnce(new Error("authentication required"))
    const dArchErr = makeActionDeps()
    await runHandOffArchitectToWriterAction(dArchErr)
    expect(dArchErr.setAuthRequired).toHaveBeenCalledWith(true)

    // Parallel audit: architect stale -> load fails -> create fallback -> switch back to reviewer
    mockSwitchSlot.mockResolvedValue({ connected: true, activeSlot: "reviewer" })
    mockLoadSession.mockRejectedValueOnce(new Error("arch expired"))
    mockCreateSession.mockResolvedValueOnce({ sessionId: "arch-new-1", attachedLocalMcp: true })
    const dPar = makeActionDeps()
    await runPrepareParallelAuditAction(dPar)
    expect(dPar.setSlotComposerText).toHaveBeenCalledWith("architect", expect.any(String))
    expect(dPar.appendSystemMessage).toHaveBeenCalledWith("antigravityAcp.handoff.parallelAuditPrepared", "reviewer")

    // Parallel audit: architect already ready + listChapterDrafts fails
    useAntigravityAcpStore.setState((s) => ({
      slots: {
        ...s.slots,
        architect: { ...s.slots.architect, sessionId: "arch-ready", localMcpStale: false },
      },
    }))
    mockListChapterDrafts
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("draft list err"))
    const dPar2 = makeActionDeps()
    await runPrepareParallelAuditAction(dPar2)
    expect(dPar2.setSlotComposerText).toHaveBeenCalledWith("architect", expect.any(String))
  })
})

describe("AcpDraftDrawerReviewScorecard full coverage", () => {
  it("covers pure helpers, all provenance badges, dimensions grid, refresh, prefill, and errors", async () => {
    expect(resolveReviewScorecardSnapshot(null, "d1", "ch01.md")).toBeNull()
    expect(computeMedianSixDimScore(undefined)).toBeNull()
    expect(computeMedianSixDimScore({})).toBeNull()
    expect(
      computeMedianSixDimScore({
        thrill: { score: 8.5 } as never,
        consistency: { score: 9.0 } as never,
        pacing: { score: 9.5 } as never,
      }),
    ).toBe(9.0)
    expect(
      computeMedianSixDimScore({
        thrill: { score: 8.0 } as never,
        pacing: { score: 9.0 } as never,
      }),
    ).toBe(8.5)

    // Draft fallback snapshot (no external_draft_states)
    const fallbackSnap = resolveReviewScorecardSnapshot(
      {
        draft: { draft_id: "d1", draft_status: "ready" },
        decision_gates: {
          consistency: { verdict: "pass" },
          anti_ai: { verdict: "warning" },
          quality: { verdict: "unknown" },
          overall: "warning",
        },
        updated_at: "2026-12-18T00:00:00Z",
      } as never,
      "d1",
      "ch01.md",
    )
    expect(fallbackSnap?.draftId).toBe("d1")

    // Render with empty projectPath -> null
    const { rerender } = render(<AcpDraftDrawerReviewScorecard projectPath="   " />)
    expect(screen.queryByTestId("acp-review-scorecard")).toBeNull()

    // Render with independent reviewer + blockers + 6 dims
    const onPrefill = vi.fn()
    mockListChapterDrafts.mockResolvedValue([
      { id: "d1", chapterName: "ch01.md", status: "ready", createdAt: 10 },
    ])
    mockLoadNovelSessionStatus.mockResolvedValue({
      external_draft_states: {
        d1: {
          chapter_name: "ch01.md",
          draft_status: "ready",
          reviewer_profile: "reviewer",
          decision_gates: {
            consistency: { verdict: "fail", repair_suggestions: ["Fix canon"] },
            anti_ai: { verdict: "warning" },
            quality: { verdict: "other" },
            overall: "fail",
          },
          dimension_results: {
            pacing: { score: 8.2 },
            hook: { score: 9.1 },
          },
        },
      },
    })
    rerender(<AcpDraftDrawerReviewScorecard projectPath="C:/book" onPrefillFixPrompt={onPrefill} />)
    await waitFor(() => expect(screen.getByTestId("acp-review-scorecard")).toBeTruthy())
    expect(screen.getByTestId("acp-review-provenance-badge").getAttribute("data-provenance")).toBe("independent-ro")
    expect(screen.getByTestId("acp-review-scorecard-dims")).toBeTruthy()

    fireEvent.click(screen.getByTestId("acp-review-scorecard-prefill-fix-btn"))
    expect(onPrefill).toHaveBeenCalledWith(expect.stringContaining("Fix canon"))

    // Switch to non-independent provenance on refresh
    mockLoadNovelSessionStatus.mockResolvedValueOnce({
      external_draft_states: {
        d1: {
          chapter_name: "ch01.md",
          draft_status: "pending",
          reviewer_profile: "writer-sub",
          decision_gates: {
            consistency: { verdict: "pass" },
            anti_ai: { verdict: "pass" },
            quality: { verdict: "pass" },
            overall: "pass",
          },
        },
      },
    })
    fireEvent.click(screen.getByTestId("acp-review-scorecard-refresh"))
    await waitFor(() =>
      expect(screen.getByTestId("acp-review-provenance-badge").getAttribute("data-provenance")).toBe("non-independent"),
    )

    // Unverified provenance + error fallback paths
    mockLoadNovelSessionStatus.mockResolvedValueOnce({
      external_draft_states: {
        d1: {
          chapter_name: "ch01.md",
          draft_status: "pending",
          decision_gates: {
            consistency: { verdict: "pass" },
            anti_ai: { verdict: "pass" },
            quality: { verdict: "pass" },
            overall: "pass",
          },
        },
      },
    })
    fireEvent.click(screen.getByTestId("acp-review-scorecard-refresh"))
    await waitFor(() =>
      expect(screen.getByTestId("acp-review-provenance-badge").getAttribute("data-provenance")).toBe("unverified"),
    )

    mockListChapterDrafts.mockRejectedValueOnce(new Error("io err"))
    mockLoadNovelSessionStatus.mockRejectedValueOnce(new Error("status err"))
    fireEvent.click(screen.getByTestId("acp-review-scorecard-refresh"))
    await waitFor(() => expect(screen.queryByTestId("acp-review-scorecard")).toBeNull())
  })
})

describe("MainControlZeroKeyStewardBar full coverage", () => {
  it("runs all 4 zero-key actions, handles blocked/empty drafts, error alert, and dismiss", async () => {
    const { rerender } = render(<MainControlZeroKeyStewardBar projectPath="  " t={tStub} />)
    expect(screen.queryByTestId("main-control-zero-key-steward-bar")).toBeNull()

    rerender(<MainControlZeroKeyStewardBar projectPath="C:/book" t={tStub} />)

    // 1. Overview with record details
    mockRunStewardBridgeRequest.mockResolvedValueOnce({
      summary: "3 chapters ready",
      chapterCount: 3,
      healthy: true,
      stage: "drafting",
      pending: [1, 2],
      extraIgnored: "fifth",
    })
    fireEvent.click(screen.getByTestId("main-control-zero-key-overview-btn"))
    await waitFor(() => expect(screen.getByTestId("main-control-zero-key-result")).toBeTruthy())
    expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("3 chapters ready")

    // Dismiss result
    fireEvent.click(screen.getByTestId("main-control-zero-key-dismiss-btn"))
    expect(screen.queryByTestId("main-control-zero-key-result")).toBeNull()

    // 2. Memory lint (plain string result)
    mockRunStewardBridgeRequest.mockResolvedValueOnce("All clean")
    fireEvent.click(screen.getByTestId("main-control-zero-key-memory-lint-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("All clean"),
    )

    // 3. Follow-up (fallback summary)
    mockRunStewardBridgeRequest.mockResolvedValueOnce({ workflowHint: "Review ch04" })
    fireEvent.click(screen.getByTestId("main-control-zero-key-followup-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("Review ch04"),
    )

    // 4. Mechanical gate: no draft -> pass -> blocked
    mockListChapterDrafts.mockResolvedValueOnce([])
    fireEvent.click(screen.getByTestId("main-control-zero-key-gate-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("noDraftFound"),
    )

    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d1", chapterName: "ch01.md", content: "正文", status: "ready", createdAt: 10 },
    ])
    mockRunMechanicalGateForMcp.mockResolvedValueOnce({
      verdict: "pass",
      summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
      metricsSummary: { slopClassification: "low" },
    })
    fireEvent.click(screen.getByTestId("main-control-zero-key-gate-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("gatePass"),
    )

    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d2", chapterName: "ch02.md", content: "正文2", status: "ready", createdAt: 20 },
    ])
    mockRunMechanicalGateForMcp.mockResolvedValueOnce({
      verdict: "fail",
      summary: { p0ErrorCount: 1, p0WarningCount: 0, p1ErrorCount: 2, p1WarningCount: 0 },
      metricsSummary: { slopClassification: "high" },
    })
    fireEvent.click(screen.getByTestId("main-control-zero-key-gate-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-zero-key-result").textContent).toContain("gateBlocked"),
    )

    // Error catch
    mockRunStewardBridgeRequest.mockRejectedValueOnce(new Error("bridge failed"))
    fireEvent.click(screen.getByTestId("main-control-zero-key-overview-btn"))
    await waitFor(() => expect(screen.getByTestId("main-control-zero-key-error").textContent).toContain("bridge failed"))
  })
})

describe("AcpStewardReceiptStrip & AcpPermissionApprovalList full coverage", () => {
  it("covers all steward strip jump routes, navigation events, pagination, and dismissals", () => {
    const tools = [
      "ops.export_book",
      "planning.upsert_storyline",
      "planning.upsert_chronicle",
      "planning.upsert_character_state",
      "planning.upsert_scene_beat",
      "world.set_genre",
    ]
    useAntigravityAcpStore.setState({
      transcript: [
        {
          id: "m1",
          role: "assistant",
          text: "done",
          createdAt: 1,
          tools: tools.map((name, idx) => ({
            id: `tc-${idx}`,
            title: name,
            status: "completed",
          })),
        },
      ],
    })

    const { rerender } = render(<AcpStewardReceiptStrip activeSlot="reviewer" t={tStub} />)
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()

    rerender(<AcpStewardReceiptStrip activeSlot="writer" t={tStub} />)
    expect(screen.getByTestId("acp-steward-receipt-pager")).toBeTruthy()

    // Click open button across each paged tool receipt
    for (let i = 0; i < tools.length; i += 1) {
      fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
      if (i < tools.length - 1) {
        fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
      }
    }
    fireEvent.click(screen.getByTestId("acp-steward-receipt-prev"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss-current"))

    // Dispatch open_view & open_file events
    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_view", view: "workbench", timestamp: 1000 },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(useWikiStore.getState().activeView).toBe("workbench")

    act(() => {
      window.dispatchEvent(
        new CustomEvent(STEWARD_NAVIGATE_EVENT, {
          detail: { action: "open_file", filePath: "chapters/ch01.md", timestamp: 1001 },
        }),
      )
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    expect(useWikiStore.getState().activeView).toBe("wiki")

    // Test world/character/review domain jump routes
    act(() => {
      useAntigravityAcpStore.setState({
        transcript: [
          {
            id: "m2",
            role: "assistant",
            text: "done2",
            createdAt: 2,
            tools: [
              { id: "w0", title: "world.set_genre", status: "completed" },
              { id: "w1", title: "world.upsert_section", status: "completed" },
              { id: "c1", title: "character.bind_aura", status: "completed" },
              { id: "r1", title: "review.update_anti_ai_rule", status: "completed" },
              { id: "r2", title: "review.run_six_dim", status: "completed" },
            ],
          },
        ],
      })
    })
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-next"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-open-btn"))
    fireEvent.click(screen.getByTestId("acp-steward-receipt-dismiss"))
    expect(screen.queryByTestId("acp-steward-receipt-strip")).toBeNull()
  })

  it("covers high-risk permission card override flow, allow_always lock, submitting spinners, and read-only batch approve", () => {
    const handleDecision = vi.fn().mockResolvedValue(undefined)
    const highRiskPerm: AcpPendingPermission = {
      requestId: "p-high",
      sessionId: "sid-1",
      title: "Overwrite formal files",
      toolKind: "edit",
      locations: [".novel/status.json", "chapters/ch01.md"],
      rawInputSummary: "write .novel/status.json",
      options: [
        { optionId: "allow_always", name: "Always", kind: "allow_always" },
        { optionId: "allow_once", name: "Once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    }
    const roPerm1: AcpPendingPermission = {
      requestId: "p-ro-1",
      sessionId: "sid-1",
      title: "Read outline",
      toolKind: "read",
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    }
    const roPerm2: AcpPendingPermission = {
      requestId: "p-ro-2",
      sessionId: "sid-1",
      title: "Search canon",
      toolKind: "search",
      options: [{ optionId: "custom_ok", name: "Proceed", kind: "custom" }],
    }

    const { rerender } = render(
      <>
        <AcpPermissionHighRiskAlert
          requestId="none"
          risk={{ level: "normal", categories: [], matchedPaths: [], isReadOnlyTool: true }}
          t={tStub}
        />
        <AcpPermissionApprovalList
          pendingPermissions={[highRiskPerm, roPerm1, roPerm2]}
          submittingPermIds={{}}
          handlePermissionDecision={handleDecision}
          t={tStub}
        />
      </>,
    )

    // Batch read-only bar triggers ONLY the 2 read-only permissions
    fireEvent.click(screen.getByTestId("acp-perm-batch-readonly-btn"))
    expect(handleDecision).toHaveBeenCalledWith("p-ro-1", "allow_once")
    expect(handleDecision).toHaveBeenCalledWith("p-ro-2", "custom_ok")

    // High-risk allow_always stays locked even after override checkbox is checked
    const allowAlwaysBtn = screen.getByTestId("acp-perm-opt-p-high-allow_always") as HTMLButtonElement
    const allowOnceBtn = screen.getByTestId("acp-perm-opt-p-high-allow_once") as HTMLButtonElement
    expect(allowAlwaysBtn.disabled).toBe(true)
    expect(allowOnceBtn.disabled).toBe(true)

    fireEvent.click(screen.getByTestId("acp-perm-high-risk-override-p-high"))
    expect(allowAlwaysBtn.disabled).toBe(true)
    expect(allowOnceBtn.disabled).toBe(false)

    fireEvent.click(allowOnceBtn)
    expect(handleDecision).toHaveBeenCalledWith("p-high", "allow_once", true)

    fireEvent.click(screen.getByTestId("acp-perm-opt-p-high-reject_once"))
    expect(handleDecision).toHaveBeenCalledWith("p-high", "reject_once")

    fireEvent.click(screen.getByTestId("acp-perm-cancel-p-high"))
    expect(handleDecision).toHaveBeenCalledWith("p-high", null)

    // Submitting spinner states
    rerender(
      <AcpPermissionApprovalList
        pendingPermissions={[highRiskPerm, roPerm1]}
        submittingPermIds={{ "p-high": "reject_once", "p-ro-1": "__cancel__" }}
        handlePermissionDecision={handleDecision}
        t={tStub}
      />,
    )
    expect(screen.getByTestId("acp-perm-opt-p-high-reject_once").getAttribute("aria-busy")).toBe("true")
    expect(screen.getByTestId("acp-perm-cancel-p-ro-1").getAttribute("aria-busy")).toBe("true")
  })
})
