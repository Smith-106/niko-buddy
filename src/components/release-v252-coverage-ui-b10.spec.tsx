// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TFunction } from "i18next"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  createDirectory: vi.fn(),
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  moveFileToTrash: vi.fn(),
  thrillChartShouldThrow: false,
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
      i18n: { language: "zh" },
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: (...args: unknown[]) => mocks.createDirectory(...args),
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    writeFile: (...args: unknown[]) => mocks.writeFile(...args),
  }
})

vi.mock("@/lib/trash", () => ({
  moveFileToTrash: (...args: unknown[]) => mocks.moveFileToTrash(...args),
}))

vi.mock("./layout/planned-views", () => ({
  getPlannedView: (view: string) =>
    view === "known-planned"
      ? { view: "known-planned", labelKey: "planned.title", descKey: "planned.desc" }
      : undefined,
}))

vi.mock("./novel/craft/thrill-echarts", () => ({
  TensionCurveChart: () => {
    if (mocks.thrillChartShouldThrow) {
      throw new Error("echarts boom")
    }
    return <div data-testid="mock-tension-chart" />
  },
  BeatIntensityChart: () => <div data-testid="mock-beat-chart" />,
  SixDimRadarChart: () => <div data-testid="mock-radar-chart" />,
}))

vi.mock("./novel/antigravity-acp-view", () => ({
  AntigravityAcpView: () => <div data-testid="mock-acp-view" />,
}))

import { useFileSyncStore } from "@/stores/file-sync-store"
import { useWikiStore } from "@/stores/wiki-store"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { PlannedView } from "./layout/planned-view"
import {
  isBelowBookOptSidebarBreakpoint,
  requestSidebarExpand,
  subscribeSidebarExpand,
  useIsBelowBookOptSidebarBreakpoint,
} from "./layout/sidebar-breakpoint"
import { getMainGenreLabel } from "@/lib/novel/planning/outline-genres"
import { commitThemeChange } from "@/lib/theme-catalog"
import {
  __resetLifecycleFlushesForTest,
  registerLifecycleFlush,
  runLifecycleFlushes,
} from "@/lib/lifecycle-flush"
import {
  ReportCallout,
  ReportPage,
  ReportSection,
  reportToneClass,
} from "./novel/report-page"
import { ExemplarMarkDialog } from "./chat/chat-exemplar-dialog"
import {
  BoundedReplanDraftPanel,
  RevisionImpactKpiBar,
  RippleCanonPanel,
  RippleChaptersPanel,
  RippleThreadsPanel,
} from "./novel/revision-impact-panels"
import { ThrillDashboard } from "./novel/craft/thrill-dashboard"
import {
  loadMainControlEngineMode,
  MainControlAcpEmbeddedPane,
  MainControlEngineSwitcher,
  saveMainControlEngineMode,
} from "./novel/main-control-acp-embedded"
import { isMcpTokenStatus, writeAntigravityMcpConfig } from "@/commands/mcp-server"
import {
  deleteGenerationHistoryEntry,
  listGenerationHistory,
  saveGenerationHistoryEntry,
  type GenerationHistoryKind,
} from "@/lib/novel/review/generation-history"

const tStub = ((key: string) => key) as unknown as TFunction

describe("release v2.52 coverage UI batch 10", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.thrillChartShouldThrow = false
    mocks.invoke.mockResolvedValue({ ok: true })
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFile.mockResolvedValue(undefined)
    mocks.moveFileToTrash.mockResolvedValue(undefined)
    __resetLifecycleFlushesForTest()
  })

  afterEach(() => {
    cleanup()
    __resetLifecycleFlushesForTest()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("covers file-sync-store, outline-genres, theme-catalog, lifecycle-flush, and sidebar-breakpoint branches", async () => {
    // 1. file-sync-store
    useFileSyncStore.getState().setTasks("invalid" as never)
    expect(useFileSyncStore.getState().tasks).toEqual([])
    useFileSyncStore.getState().setTasks([{ path: "a.md", status: "pending" } as never])
    expect(useFileSyncStore.getState().tasks).toHaveLength(1)
    useFileSyncStore.getState().setRunning(true)
    useFileSyncStore.getState().setLastError("disk full")
    useFileSyncStore.getState().clear()
    expect(useFileSyncStore.getState().running).toBe(false)
    expect(useFileSyncStore.getState().lastError).toBeNull()

    // 2. outline-genres
    expect(getMainGenreLabel("male", "xuanhuan")).toBe("玄幻")
    expect(getMainGenreLabel("male", "nonexistent")).toBe("nonexistent")
    expect(getMainGenreLabel("unknown-channel", "xuanhuan")).toBe("xuanhuan")

    // 3. theme-catalog commitThemeChange sync throw, async reject, and defaults
    commitThemeChange("dark")
    commitThemeChange("light", {
      setTheme: vi.fn(),
      applyTheme: vi.fn(),
      saveTheme: () => {
        throw new Error("sync save fail")
      },
      source: "b10-sync",
    })
    commitThemeChange("eye-care", {
      saveTheme: () => Promise.reject(new Error("async save fail")),
      source: "b10-async",
    })
    await new Promise((r) => setTimeout(r, 10))

    // 4. lifecycle-flush empty id, overwritten task unregister, empty run, dedup, throw & timeout
    const noopUnreg = registerLifecycleFlush("", () => {})
    noopUnreg()
    const staleUnreg = registerLifecycleFlush("dup", () => {})
    const activeUnreg = registerLifecycleFlush("dup", () => {})
    staleUnreg()
    activeUnreg()
    expect(await runLifecycleFlushes()).toEqual({ total: 0, settled: 0, failed: 0, timedOut: false })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    let releaseSlow!: () => void
    registerLifecycleFlush("fail-task", () => {
      throw new Error("flush fail")
    })
    registerLifecycleFlush(
      "slow-task",
      () =>
        new Promise<void>((res) => {
          releaseSlow = res
        }),
    )
    const p1 = runLifecycleFlushes({ timeoutMs: 15 })
    const p2 = runLifecycleFlushes({ timeoutMs: 15 })
    const [res, res2] = await Promise.all([p1, p2])
    expect(res2).toEqual(res)
    expect(res.timedOut).toBe(true)
    expect(res.failed).toBe(1)
    releaseSlow()
    await new Promise((r) => setTimeout(r, 10))
    warnSpy.mockRestore()

    // 5. sidebar-breakpoint: multiple subscribers + resize + expand signal
    expect(isBelowBookOptSidebarBreakpoint(undefined)).toBe(false)
    expect(isBelowBookOptSidebarBreakpoint(Number.NaN)).toBe(false)
    expect(isBelowBookOptSidebarBreakpoint(1000)).toBe(true)
    expect(isBelowBookOptSidebarBreakpoint(1600)).toBe(false)

    const h1 = renderHook(() => useIsBelowBookOptSidebarBreakpoint())
    const h2 = renderHook(() => useIsBelowBookOptSidebarBreakpoint())
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    h1.unmount()
    h2.unmount()

    const expandSpy = vi.fn()
    const unsubExpand = subscribeSidebarExpand(expandSpy)
    requestSidebarExpand()
    expect(expandSpy).toHaveBeenCalledTimes(1)
    unsubExpand()
  })

  it("covers PlannedView, ReportPage/Section/Callout, and ExemplarMarkDialog branches", () => {
    // 1. PlannedView: known & unknown spec
    const known = render(<PlannedView view="known-planned" />)
    expect(screen.getByTestId("planned-view-title")).toHaveTextContent("planned.title")
    expect(screen.getByTestId("planned-view-desc")).toHaveTextContent("planned.desc")
    fireEvent.click(screen.getByTestId("planned-view-back"))
    expect(useWikiStore.getState().activeView).toBe("workbench")
    known.unmount()

    const unknown = render(<PlannedView view="mystery-view" />)
    expect(screen.getByTestId("planned-view-title")).toHaveTextContent("mystery-view")
    expect(screen.queryByTestId("planned-view-desc")).toBeNull()
    unknown.unmount()

    // 2. ReportPage / ReportSection / ReportCallout
    const reportView = render(
      <>
        <ReportPage title="PlainTitle">
          <ReportSection>
            <ReportCallout tone="ok" compact>
              ok-compact
            </ReportCallout>
          </ReportSection>
        </ReportPage>
        <ReportPage title="RichTitle" description="Desc" actions={<button type="button">Act</button>}>
          <ReportSection title="SecTitle">
            <ReportCallout tone="error">err-full</ReportCallout>
          </ReportSection>
        </ReportPage>
      </>,
    )
    expect(reportToneClass("warn")).toContain("warning")
    reportView.unmount()

    // 3. ExemplarMarkDialog: all mark types, >60 char truncation, chapterId branches, delete confirm/cancel, A/B score, feedback
    const callbacks = {
      onClose: vi.fn(),
      onMarkTypeChange: vi.fn(),
      onNoteChange: vi.fn(),
      onDeleteRequest: vi.fn(),
      onDeleteCancel: vi.fn(),
      onDeleteConfirm: vi.fn(),
      onABScore: vi.fn(),
      onSubmit: vi.fn(),
    }
    const longText = "一".repeat(75)
    const exDialog = render(
      <ExemplarMarkDialog
        dialog={{ open: true, text: "selected snippet", chapterId: "ch-01" }}
        markType="style"
        note="note-1"
        count={3}
        feedback="saved ok"
        list={[
          { exemplarId: "e1", text: longText, markType: "voice", chapterId: "ch-01" } as never,
          { exemplarId: "e2", text: "short", markType: "pacing", chapterId: "chat-selection" } as never,
          { exemplarId: "e3", text: "style sample", markType: "style", chapterId: "ch-02" } as never,
        ]}
        deleteConfirmId="e3"
        t={(k) => k}
        {...callbacks}
      />,
    )
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "voice" } })
    expect(callbacks.onMarkTypeChange).toHaveBeenCalledWith("voice")
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "updated" } })
    expect(callbacks.onNoteChange).toHaveBeenCalledWith("updated")
    fireEvent.click(screen.getAllByText("common.delete")[0]!)
    expect(callbacks.onDeleteRequest).toHaveBeenCalledWith("e1")
    fireEvent.click(screen.getByText("chat.confirmDelete"))
    expect(callbacks.onDeleteConfirm).toHaveBeenCalledWith("e3")
    fireEvent.click(screen.getAllByText("common.cancel")[0]!)
    expect(callbacks.onDeleteCancel).toHaveBeenCalled()
    fireEvent.click(screen.getAllByText("1★")[0]!)
    expect(callbacks.onABScore).toHaveBeenCalledWith(1, "enabled")
    fireEvent.click(screen.getAllByText("5★")[1]!)
    expect(callbacks.onABScore).toHaveBeenCalledWith(5, "disabled")
    fireEvent.click(screen.getByText("chat.markAnchor"))
    expect(callbacks.onSubmit).toHaveBeenCalled()
    exDialog.unmount()

    // Empty list + empty feedback branch
    const emptyEx = render(
      <ExemplarMarkDialog
        dialog={{ open: true, text: "x", chapterId: "chat-selection" }}
        markType="pacing"
        note=""
        count={0}
        feedback=""
        list={[]}
        deleteConfirmId={null}
        t={(k) => k}
        {...callbacks}
      />,
    )
    emptyEx.unmount()
  })

  it("covers revision-impact-panels empty and populated branches", () => {
    const emptyReport = {
      riskLevel: "low" as const,
      totalChaptersAfterSource: 3,
      rippleChapters: [],
      impactedForeshadows: [],
      impactedSubplots: [],
      impactedResources: [],
      impactedTerms: [],
      impact: { affectedEdges: [] },
      replanDraft: { boundedCount: 0, totalStaleChapters: 0, items: [] },
    }
    const emptyView = render(
      <>
        <RevisionImpactKpiBar report={emptyReport as never} reviewedCount={0} />
        <RippleChaptersPanel
          chapters={[]}
          reviewedChapters={new Set()}
          onToggleReviewed={vi.fn()}
          onOpenChapter={vi.fn()}
        />
        <RippleThreadsPanel
          report={emptyReport as never}
          onOpenForeshadowing={vi.fn()}
          onOpenStorylines={vi.fn()}
        />
        <RippleCanonPanel
          edges={[]}
          resources={[]}
          onOpenCanon={vi.fn()}
          onOpenStateLedger={vi.fn()}
        />
        <BoundedReplanDraftPanel
          report={emptyReport as never}
          maxChapters={5}
          copied={false}
          onMaxChaptersChange={vi.fn()}
          onCopyChecklist={vi.fn()}
          onOpenSceneBeats={vi.fn()}
          onOpenFollowUp={vi.fn()}
          onOpenChapter={vi.fn()}
        />
      </>,
    )
    expect(screen.getByTestId("revision-impact-chapters-empty")).toBeInTheDocument()
    emptyView.unmount()

    const onToggleReviewed = vi.fn()
    const onOpenChapter = vi.fn()
    const onMaxChaptersChange = vi.fn()
    const richReport = {
      riskLevel: "high" as const,
      totalChaptersAfterSource: 5,
      rippleChapters: [
        {
          chapterNumber: 4,
          title: "Ch4",
          affectedEntities: ["Hero"],
          signalKinds: ["prose", "outline"],
          riskLevel: "high",
          foreshadowingNames: [],
          resourceNames: [],
        },
        {
          chapterNumber: 5,
          title: "Ch5",
          affectedEntities: ["Sword"],
          signalKinds: ["foreshadowing"],
          riskLevel: "medium",
          foreshadowingNames: [],
          resourceNames: [],
        },
      ],
      impactedForeshadows: [
        { id: "f1", name: "F1", plantedChapter: 1, resolvedChapter: 5, description: "desc1" },
        { id: "f2", name: "F2", plantedChapter: 2 },
      ],
      impactedSubplots: [
        { id: "s1", title: "Sub1", status: "active", summary: "sum1" },
        { id: "s2", title: "Sub2", status: "paused" },
      ],
      impactedResources: [
        { item: "Gold", currentHolder: "Hero", acquiredChapter: 1, currentBalance: 50, unit: "枚" },
        { item: "Ring", currentHolder: "", acquiredChapter: 2, currentBalance: 1 },
        { item: "Scroll", currentHolder: "Mage", acquiredChapter: 3 },
      ],
      impactedTerms: [],
      impact: {
        affectedEdges: [
          { id: "e1", source_id: "Hero", predicate: "owns", target_id: "Sword", edge_kind: "fact" },
        ],
      },
      replanDraft: {
        boundedCount: 2,
        totalStaleChapters: 2,
        items: [
          { chapterNumber: 4, title: "Ch4", action: "replan_outline", affectedEntities: ["Hero"] },
          { chapterNumber: 5, title: "Ch5", action: "recheck_continuity", affectedEntities: ["Sword"] },
        ],
      },
    }
    render(
      <>
        <RevisionImpactKpiBar report={richReport as never} reviewedCount={1} />
        <RippleChaptersPanel
          chapters={richReport.rippleChapters as never}
          reviewedChapters={new Set([4])}
          onToggleReviewed={onToggleReviewed}
          onOpenChapter={onOpenChapter}
        />
        <RippleThreadsPanel
          report={richReport as never}
          onOpenForeshadowing={vi.fn()}
          onOpenStorylines={vi.fn()}
        />
        <RippleCanonPanel
          edges={richReport.impact.affectedEdges as never}
          resources={richReport.impactedResources as never}
          onOpenCanon={vi.fn()}
          onOpenStateLedger={vi.fn()}
        />
        <BoundedReplanDraftPanel
          report={richReport as never}
          maxChapters={10}
          copied={true}
          onMaxChaptersChange={onMaxChaptersChange}
          onCopyChecklist={vi.fn()}
          onOpenSceneBeats={vi.fn()}
          onOpenFollowUp={vi.fn()}
          onOpenChapter={onOpenChapter}
        />
      </>,
    )
    fireEvent.click(screen.getByTestId("ripple-chapter-check-4"))
    expect(onToggleReviewed).toHaveBeenCalledWith(4)
    fireEvent.click(screen.getByTestId("ripple-chapter-open-5"))
    expect(onOpenChapter).toHaveBeenCalledWith(5)
    fireEvent.change(screen.getByTestId("revision-impact-max-replan"), { target: { value: "20" } })
    expect(onMaxChaptersChange).toHaveBeenCalledWith(20)
  })

  it("covers ThrillDashboard empty, ratio tiers, sixDimScores, and chart error boundary", async () => {
    // 1. null result empty state + actions
    const empty = render(<ThrillDashboard result={null} />)
    fireEvent.click(screen.getByText("components.novelCraft.thrillDashboard.goWrite"))
    expect(useWikiStore.getState().activeView).toBe("wiki")
    fireEvent.click(screen.getByText("components.novelCraft.thrillDashboard.goImport"))
    expect(useWikiStore.getState().activeView).toBe("bookAnalysis")
    empty.unmount()

    // 2. empty hits + no chapterTitle + sixDimScores (finite & missing/NaN)
    const zeroHits = render(
      <ThrillDashboard
        result={{ hits: [], tensionCurve: [] } as never}
        sixDimScores={{ thrill: 9.2, pacing: Number.NaN }}
      />,
    )
    await screen.findByTestId("mock-radar-chart")
    zeroHits.unmount()

    // 3. ratio === Infinity (open > 0, closed === 0) + arcId missing & weightedIntensity > 1
    const infView = render(
      <ThrillDashboard
        chapterTitle="第 1 章"
        result={{
          tensionCurve: [],
          hits: [
            {
              beatType: "hook",
              rawIntensity: 0.9,
              weightedIntensity: 1.4,
              positionRatio: 0.2,
              closureState: "open",
            },
          ],
        } as never}
      />,
    )
    await screen.findByTestId("mock-tension-chart")
    expect(screen.getByText("∞")).toBeInTheDocument()
    infView.unmount()

    // 4. ratio in (1.5, 3] warning + closed & open rows with arcId
    const midView = render(
      <ThrillDashboard
        result={{
          tensionCurve: [],
          hits: [
            { beatType: "a", rawIntensity: 0.5, weightedIntensity: 0.8, positionRatio: 0.1, closureState: "open", arcId: "arc-1" },
            { beatType: "b", rawIntensity: 0.6, weightedIntensity: 0.9, positionRatio: 0.4, closureState: "open", arcId: "arc-1" },
            { beatType: "c", rawIntensity: 0.7, weightedIntensity: 1.2, positionRatio: 0.8, closureState: "closed", arcId: "arc-1" },
          ],
        } as never}
      />,
    )
    await screen.findByTestId("mock-tension-chart")
    expect(screen.getByText("2.00")).toBeInTheDocument()
    midView.unmount()

    // 5. ratio <= 1.5 (success) + error boundary catch
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.thrillChartShouldThrow = true
    const errView = render(
      <ThrillDashboard
        result={{
          tensionCurve: [],
          hits: [
            { beatType: "c", rawIntensity: 0.7, weightedIntensity: 0.7, positionRatio: 0.5, closureState: "closed" },
          ],
        } as never}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText("craft.thrillDashboard.chartFailed")).toBeInTheDocument()
    })
    errView.unmount()
    errSpy.mockRestore()
  })

  it("covers main-control-acp-embedded, commands/mcp-server guards, and generation-history kinds", async () => {
    // 1. main-control-acp-embedded storage + error fallback + switcher + embedded pane
    window.localStorage.setItem("niko-buddy:main-control-engine-mode:v1", "acp")
    expect(loadMainControlEngineMode()).toBe("acp")
    saveMainControlEngineMode("builtin")
    expect(loadMainControlEngineMode()).toBe("builtin")

    const origStorage = window.localStorage
    Object.defineProperty(window, "localStorage", {
      value: {
        getItem: () => {
          throw new Error("denied")
        },
        setItem: () => {
          throw new Error("denied")
        },
      },
      configurable: true,
    })
    expect(loadMainControlEngineMode()).toBe("builtin")
    saveMainControlEngineMode("acp")
    Object.defineProperty(window, "localStorage", { value: undefined, configurable: true })
    expect(loadMainControlEngineMode()).toBe("builtin")
    saveMainControlEngineMode("acp")
    Object.defineProperty(window, "localStorage", { value: origStorage, configurable: true })

    const prevAcp = useAntigravityAcpStore.getState()
    const setComposerSpy = vi.fn()
    try {
      act(() => {
        useAntigravityAcpStore.setState({
          status: { ...(prevAcp.status ?? {}), connected: true } as never,
          slots: {
            ...prevAcp.slots,
            writer: { ...prevAcp.slots.writer, pendingPermissions: [{ requestId: "p1" } as never] },
          },
          setSlotComposerText: setComposerSpy,
        })
      })
      const onChange = vi.fn()
      const onStandalone = vi.fn()
      const paneView = render(
        <>
          <MainControlEngineSwitcher engineMode="acp" onChange={onChange} t={tStub} />
          <MainControlEngineSwitcher engineMode="builtin" onChange={onChange} t={tStub} />
          <MainControlAcpEmbeddedPane
            goalText="推进下一章冲突"
            onOpenDraftsTab={vi.fn()}
            onOpenStandaloneAcp={onStandalone}
            t={tStub}
          />
          <MainControlAcpEmbeddedPane
            goalText="   "
            onOpenDraftsTab={vi.fn()}
            onOpenStandaloneAcp={onStandalone}
            t={tStub}
          />
        </>,
      )
      await screen.findAllByTestId("mock-acp-view")
      expect(screen.getAllByTestId("main-control-engine-acp-connected-dot")).toHaveLength(2)
      expect(screen.getAllByTestId("main-control-engine-acp-perm-badge")).toHaveLength(2)
      fireEvent.click(screen.getAllByTestId("main-control-engine-builtin")[0]!)
      fireEvent.click(screen.getAllByTestId("main-control-engine-acp")[1]!)
      expect(onChange).toHaveBeenCalledWith("builtin")
      expect(onChange).toHaveBeenCalledWith("acp")
      fireEvent.click(screen.getByTestId("main-control-acp-prefill-goal"))
      expect(setComposerSpy).toHaveBeenCalledWith("writer", "推进下一章冲突")
      fireEvent.click(screen.getAllByTestId("main-control-acp-open-standalone")[0]!)
      expect(onStandalone).toHaveBeenCalled()
      paneView.unmount()
    } finally {
      act(() => {
        useAntigravityAcpStore.setState({
          status: prevAcp.status,
          slots: prevAcp.slots,
          setSlotComposerText: prevAcp.setSlotComposerText,
        })
      })
    }

    // 2. commands/mcp-server writeAntigravityMcpConfig & isMcpTokenStatus edge branches
    await writeAntigravityMcpConfig("writer-sub")
    await writeAntigravityMcpConfig("writer-sub", { dualProfile: true, compact: false })
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_server_write_antigravity_config", {
      profile: "writer-sub",
    })
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_server_write_antigravity_config", {
      profile: "writer-sub",
      dualProfile: true,
      compact: false,
    })
    const nullProto = Object.assign(Object.create(null), {
      configured: true,
      prefix: "ab",
      maskedPreview: "ab****",
      fingerprint: "fp",
      length: 64,
    })
    expect(isMcpTokenStatus(nullProto)).toBe(true)
    expect(isMcpTokenStatus(new Date())).toBe(false)
    expect(
      isMcpTokenStatus({
        configured: true,
        prefix: "a",
        maskedPreview: "a",
        fingerprint: "f",
        length: 1,
        profiles: { "  ": nullProto },
      }),
    ).toBe(false)

    // 3. generation-history all 8 kinds + skip dir/non-json/corrupt/mismatch + delete
    const allKinds: GenerationHistoryKind[] = [
      "lint",
      "review",
      "snapshot-story",
      "snapshot-translation",
      "snapshot-screenplay",
      "snapshot-fanfic",
      "snapshot-cover",
      "snapshot-film",
    ]
    const savedWithSource = await saveGenerationHistoryEntry("C:\\book", {
      kind: "snapshot-story",
      title: "Story Snap",
      sourcePath: "C:\\book\\ch1.md",
      results: [],
    })
    expect(savedWithSource.sourcePath).toBe("C:/book/ch1.md")
    const savedNoSource = await saveGenerationHistoryEntry("C:\\book", {
      kind: "snapshot-film",
      title: "Film Snap",
      results: [],
    })
    expect(savedNoSource.sourcePath).toBeUndefined()

    mocks.listDirectory.mockRejectedValueOnce(new Error("ENOENT"))
    expect(await listGenerationHistory("C:\\book", "lint")).toEqual([])

    for (const kind of allKinds) {
      mocks.listDirectory.mockResolvedValueOnce([
        { name: "subdir", path: "/d/subdir", is_dir: true },
        { name: "notes.txt", path: "/d/notes.txt", is_dir: false },
        { name: "corrupt.json", path: "/d/corrupt.json", is_dir: false },
        { name: "wrong.json", path: "/d/wrong.json", is_dir: false },
        { name: "good.json", path: `/d/${kind}.json`, is_dir: false },
      ])
      mocks.readFile
        .mockResolvedValueOnce("{bad json")
        .mockResolvedValueOnce(
          JSON.stringify({
            id: "bad-kind",
            kind: kind === "lint" ? "review" : "lint",
            title: "other",
            results: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            filePath: "/d/wrong.json",
          }),
        )
        .mockResolvedValueOnce(
          JSON.stringify({
            id: `id-${kind}`,
            kind,
            title: `title-${kind}`,
            results: [],
            createdAt: "2026-01-02T00:00:00.000Z",
            filePath: `/d/${kind}.json`,
          }),
        )
      const list = await listGenerationHistory("C:\\book", kind)
      expect(list).toHaveLength(1)
      expect(list[0]!.kind).toBe(kind)
    }

    await deleteGenerationHistoryEntry("C:\\book", "C:\\book\\a.json")
    expect(mocks.moveFileToTrash).toHaveBeenCalledWith("C:\\book", "C:/book/a.json", "history")
  })
})
