// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createRef } from "react"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  getCurrentWindow: vi.fn(),
  saveUiFontSizeScale: vi.fn(async (_v: number) => {}),
  lockState: vi.fn(async () => "unlocked" as "not_configured" | "locked" | "unlocked"),
  setPassphrase: vi.fn(async () => "unlocked" as "not_configured" | "locked" | "unlocked"),
  vaultHasAnyLlmKey: vi.fn(async (_extra?: string[]) => false),
  vaultHasSecret: vi.fn(async (_key: string) => false),
  runDuplicateDetection: vi.fn(async () => [] as Array<{ slugs: string[]; confidence: string; reason: string }>),
  addNotDuplicate: vi.fn(async () => {}),
  enqueueMerge: vi.fn(async () => {}),
  cancelTask: vi.fn(async () => {}),
  retryTask: vi.fn(async () => {}),
  getQueue: vi.fn(() => [] as Array<{ id: string; status: string; canonicalSlug: string; retryCount: number; error?: string; group: { slugs: string[] } }>),
  loadDivergenceTrace: vi.fn(async () => null as string | null),
  loadAllReferenceCandidates: vi.fn(async () => [] as Array<{ id: string; name: string; kind: string; aliases?: string[] }>),
  loadWorkflowConfig: vi.fn(async () => null as Record<string, unknown> | null),
  saveAiWorkflowMode: vi.fn(async () => {}),
  toastError: vi.fn(),
  discardedNotice: null as { key: string; value: string } | null,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: () => mocks.isTauri() }
})

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mocks.getCurrentWindow(),
}))

vi.mock("@/lib/project-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-store")>()
  return {
    ...actual,
    saveUiFontSizeScale: (v: number) => mocks.saveUiFontSizeScale(v),
    saveAiWorkflowMode: () => mocks.saveAiWorkflowMode(),
  }
})

vi.mock("@/lib/app-lock/lock-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/app-lock/lock-client")>()
  return {
    ...actual,
    lockState: () => mocks.lockState(),
    setPassphrase: () => mocks.setPassphrase(),
    vaultHasAnyLlmKey: (extra?: string[]) => mocks.vaultHasAnyLlmKey(extra),
    vaultHasSecret: (key: string) => mocks.vaultHasSecret(key),
  }
})

vi.mock("@/lib/dedup-runner", () => ({
  runDuplicateDetection: () => mocks.runDuplicateDetection(),
}))

vi.mock("@/lib/dedup-storage", () => ({
  addNotDuplicate: () => mocks.addNotDuplicate(),
}))

vi.mock("@/lib/dedup-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dedup-queue")>()
  return {
    ...actual,
    enqueueMerge: () => mocks.enqueueMerge(),
    cancelTask: () => mocks.cancelTask(),
    retryTask: () => mocks.retryTask(),
    getQueue: () => mocks.getQueue(),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadDivergenceTrace: () => mocks.loadDivergenceTrace(),
  }
})

vi.mock("@/components/settings/sections/webhook-section", () => ({
  WebhookSection: () => <div data-testid="mock-webhook-section" />,
}))

vi.mock("@/components/settings/sections/vector-health-card", () => ({
  VectorHealthCard: () => <div data-testid="mock-vector-health-card" />,
}))

vi.mock("@/lib/reference", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reference")>()
  return {
    ...actual,
    loadAllReferenceCandidates: () => mocks.loadAllReferenceCandidates(),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    loadWorkflowConfig: () => mocks.loadWorkflowConfig(),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: { error: (...a: unknown[]) => mocks.toastError(...a), success: vi.fn(), info: vi.fn() },
}))

vi.mock("@/lib/discarded-writing-config-notice", () => ({
  getDiscardedWritingConfig: () => mocks.discardedNotice,
  getDiscardedWritingConfigRevision: () => 1,
  subscribeDiscardedWritingConfig: () => () => {},
}))

import { useWikiStore } from "@/stores/wiki-store"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { APP_LOCK_STATE_CHANGED_EVENT } from "@/lib/app-lock-idle"
import {
  CreativeHubVisualCockpit,
  FollowupVisualSummary,
  GatePipelineTrack,
  computeFollowupBarWidths,
  normalizeStackedSegmentWidths,
} from "@/components/novel/governance-visual-widgets"
import { TitleBar } from "@/components/layout/title-bar"
import { AppLockSection } from "@/components/settings/sections/app-lock-section"
import { MaintenanceSection } from "@/components/settings/sections/maintenance-section"
import { ReferenceMention, type ReferenceMentionHandle } from "@/components/chat/reference-mention"
import { NovelBaseSettingsSection } from "@/components/settings/sections/novel-base-settings-section"
import { MonacoDiffEditor } from "@/components/novel/monaco-diff-editor"

describe("release v2.52 coverage UI batch 6", () => {
  const initialWikiState = useWikiStore.getState()

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(false)
    mocks.discardedNotice = null
    useWikiStore.setState(initialWikiState, true)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    Object.defineProperty(document, "hidden", { value: false, configurable: true })
  })

  it("covers governance-visual-widgets edge cases (rounding overflow, verdicts, empty & active summaries)", () => {
    expect(normalizeStackedSegmentWidths([0, -1, Number.NaN], 0, -5)).toEqual([0, 0, 0])
    // Force rounding overflow > 100 across 3 equal values so largestIdx trim branch executes
    const widths = normalizeStackedSegmentWidths([1, 1, 1, 1, 1, 1], 6, 20)
    expect(widths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100)
    const bar = computeFollowupBarWidths(1, 2, 3, 5)
    expect(bar.pendingWidthPct + bar.resolvedWidthPct).toBeLessThanOrEqual(100)

    const emptySnap = { blocked: false, blockingGate: null, cards: [] } as never
    const { container: c1 } = render(<GatePipelineTrack snapshot={emptySnap} />)
    expect(c1.firstChild).toBeNull()

    const onSelectGate = vi.fn()
    const snap = {
      blocked: true,
      blockingGate: "custom_gate",
      cards: [
        { gate: "quality", hasEvent: true, display: "pass", label: "Pass", score: 92, evidenceCount: 2 },
        { gate: "custom_gate", hasEvent: true, display: "fail", label: "Fail", score: null, evidenceCount: 0 },
        { gate: "anti_ai", hasEvent: false, display: "pending", label: "Pending", score: null, evidenceCount: 0 },
      ],
    } as never
    render(<GatePipelineTrack snapshot={snap} onSelectGate={onSelectGate} />)
    fireEvent.click(screen.getByTestId("gate-pipeline-node-custom_gate"))
    expect(onSelectGate).toHaveBeenCalledWith("custom_gate")
    cleanup()

    // Non-interactive GatePipelineTrack without blockingGate
    render(
      <GatePipelineTrack
        snapshot={{
          blocked: false,
          blockingGate: null,
          cards: [{ gate: "consistency", hasEvent: false, display: "pending", label: "Pending", score: null, evidenceCount: 0 }],
        } as never}
      />,
    )
    cleanup()

    const onOpenView = vi.fn()
    const makeReport = (verdict: "critical" | "degraded" | "healthy") =>
      ({
        verdict,
        findings: [
          { id: "f1", severity: "ok", name: "F1" },
          { id: "f2", severity: "warn", name: "F2", nameKey: "common.ok" },
          { id: "f3", severity: "error", name: "F3" },
        ],
      }) as never

    for (const v of ["critical", "degraded", "healthy"] as const) {
      render(
        <CreativeHubVisualCockpit
          report={makeReport(v)}
          snapshot={snap}
          findingPlainLabels={{ f1: { title: "Label1", body: "B1" } }}
          onOpenView={onOpenView}
          resolveFindingView={() => ({ view: "reviewCenter", label: "Review" })}
          resolveGateView={() => ({ view: "workbench", label: "WB" })}
        />,
      )
      fireEvent.click(screen.getByTestId("creative-signal-tile-f2"))
      fireEvent.click(screen.getByTestId("creative-signal-tile-f3"))
      cleanup()
    }

    // FollowupVisualSummary empty -> null, then active with loopClosureRate & resolved/pending items
    const { container: cEmpty } = render(
      <FollowupVisualSummary
        snapshot={null}
        pendingCount={0}
        resolvedCount={0}
        items={[]}
        novelReviewEntries={[]}
        loopClosureRate={null}
        typeLabels={{} as never}
      />,
    )
    expect(cEmpty.firstChild).toBeNull()

    render(
      <FollowupVisualSummary
        snapshot={snap}
        pendingCount={0}
        resolvedCount={2}
        items={[
          { id: "i1", type: "consistency", resolved: true } as never,
          { id: "i2", type: "custom_x" as never, resolved: false } as never,
        ]}
        novelReviewEntries={[{ id: "e1", resolved: false } as never]}
        loopClosureRate={0.75}
        typeLabels={{ consistency: "一致性" } as never}
        onSelectGate={onSelectGate}
      />,
    )
    expect(screen.getByTestId("followup-visual-summary")).toBeInTheDocument()
  })

  it("covers TitleBar Tauri window lifecycle errors, unmount cancellation, missing isMaximized, and breadcrumb edges", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.saveUiFontSizeScale.mockRejectedValueOnce(new Error("disk full"))
    const unlistenSpy = vi.fn()
    let resolveResize!: (fn: () => void) => void
    const resizePromise = new Promise<() => void>((r) => { resolveResize = r })

    mocks.getCurrentWindow.mockReturnValue({
      isMaximized: vi.fn().mockRejectedValueOnce(new Error("win query err")),
      onResized: vi.fn(() => resizePromise),
      minimize: vi.fn().mockRejectedValueOnce(new Error("min err")),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    })

    useWikiStore.setState({
      project: { id: "p1", name: "DemoBook", path: "C:/books/demo" } as never,
      activeView: "wiki",
      selectedFile: "chapters/",
      returnContext: { view: "review" } as never,
      uiFontSizeScale: 1,
    })

    const { unmount } = render(<TitleBar onOpenCommandPalette={vi.fn()} onToggleMobileNav={vi.fn()} />)
    // Trigger bumpFont error catch
    const incBtn = screen.getByRole("button", { name: /增大字号|Increase/i })
    fireEvent.click(incBtn)
    // Trigger minimize error catch
    const minBtn = screen.getByRole("button", { name: /最小化|Minimize/i })
    fireEvent.click(minBtn)
    // Unmount BEFORE onResized resolves -> cancelled branch invokes unlisten()
    unmount()
    await act(async () => {
      resolveResize(unlistenSpy)
      await Promise.resolve()
    })
    expect(unlistenSpy).toHaveBeenCalledTimes(1)

    // Second render: onResized rejects + toggleMaximize without isMaximized function
    mocks.getCurrentWindow.mockReturnValue({
      onResized: vi.fn(() => Promise.reject(new Error("subscribe fail"))),
      toggleMaximize: vi.fn(async () => {}),
      minimize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    })
    render(<TitleBar />)
    fireEvent.click(screen.getByTestId("titlebar-maximize-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("titlebar-maximize-btn")).toHaveAttribute("aria-pressed", "true")
    })
    cleanup()

    // Third render: getCurrentWindow throws synchronously on onResized
    let callIdx = 0
    mocks.getCurrentWindow.mockImplementation(() => {
      callIdx += 1
      if (callIdx >= 2) throw new Error("sync window boom")
      return {}
    })
    render(<TitleBar />)
    await act(async () => { await Promise.resolve() })
  })

  it("covers AppLockSection custom provider cap (>32), unlock event probe error/unmount, and non-unlocked submit", async () => {
    mocks.isTauri.mockReturnValue(true)
    const manyProviders: Record<string, unknown> = {}
    for (let i = 0; i < 35; i += 1) manyProviders[`custom-${i}`] = { apiKey: "k" }
    useWikiStore.setState({ providerConfigs: manyProviders as never })

    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.vaultHasAnyLlmKey.mockResolvedValueOnce(false)
    mocks.vaultHasSecret.mockResolvedValueOnce(true)

    const { unmount } = render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-vault-status")).toBeInTheDocument()
    })
    expect(mocks.vaultHasAnyLlmKey).toHaveBeenCalledTimes(1)
    expect(mocks.vaultHasAnyLlmKey.mock.calls[0]?.[0]).toHaveLength(32)

    // Dispatch unlock event where vaultHasAnyLlmKey rejects (probe catches -> returns null)
    mocks.vaultHasAnyLlmKey.mockRejectedValueOnce(new Error("vault read fail"))
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_LOCK_STATE_CHANGED_EVENT, { detail: "unlocked" }))
      await Promise.resolve()
    })

    // Dispatch locked event & invalid event
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_LOCK_STATE_CHANGED_EVENT, { detail: "locked" }))
      window.dispatchEvent(new CustomEvent(APP_LOCK_STATE_CHANGED_EVENT, { detail: "ignored_state" }))
    })

    // Submit with setPassphrase returning "locked" (hits updated !== "unlocked" branch)
    mocks.setPassphrase.mockResolvedValueOnce("locked")
    fireEvent.change(screen.getByTestId("app-lock-current-input"), { target: { value: "old-passphrase-123" } })
    fireEvent.change(screen.getByTestId("app-lock-new-input"), { target: { value: "new-passphrase-123" } })
    fireEvent.change(screen.getByTestId("app-lock-confirm-input"), { target: { value: "new-passphrase-123" } })
    fireEvent.click(screen.getByTestId("app-lock-section-submit"))
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-feedback")).toHaveAttribute("data-status", "ok")
    })

    // Unmount while unlock probe is pending
    let resolvePending!: (v: boolean) => void
    mocks.vaultHasAnyLlmKey.mockImplementationOnce(() => new Promise((r) => { resolvePending = r }))
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_LOCK_STATE_CHANGED_EVENT, { detail: "unlocked" }))
    })
    unmount()
    await act(async () => {
      resolvePending(true)
      await Promise.resolve()
    })

    // Also test undefined providerConfigs branch
    useWikiStore.setState({ providerConfigs: undefined as never })
    mocks.lockState.mockRejectedValueOnce(new Error("ipc down"))
    render(<AppLockSection />)
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-section-retry")).toBeInTheDocument()
    })
    mocks.lockState.mockResolvedValueOnce("unlocked")
    mocks.vaultHasAnyLlmKey.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("app-lock-section-retry"))
    await waitFor(() => {
      expect(screen.getByTestId("app-lock-unlocked-controls")).toBeInTheDocument()
    })
  })

  it("covers MaintenanceSection visibility pause/resume polling and repeat merged-key transition", async () => {
    vi.useFakeTimers()
    Object.defineProperty(document, "hidden", { value: true, configurable: true })
    useWikiStore.setState({
      project: { id: "p1", name: "Demo", path: "C:/books/demo" } as never,
      llmConfig: { provider: "openai", apiKey: "sk-1", model: "gpt-4o" } as never,
    })

    const taskA = {
      id: "t1",
      status: "processing",
      canonicalSlug: "hero",
      retryCount: 0,
      group: { slugs: ["hero", "hero-2"] },
    }
    mocks.getQueue.mockReturnValue([taskA])
    mocks.runDuplicateDetection.mockResolvedValue([
      { slugs: ["hero", "hero-2"], confidence: "high", reason: "same person" },
    ])

    render(<MaintenanceSection />)

    // Trigger scan while hidden
    const scanBtn = screen.getAllByRole("button").find((b) => /扫描|Scan/i.test(b.textContent ?? ""))!
    await act(async () => {
      fireEvent.click(scanBtn)
      await Promise.resolve()
    })

    // Become visible -> resumes polling
    Object.defineProperty(document, "hidden", { value: false, configurable: true })
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      await Promise.resolve()
    })

    // Task leaves queue -> marks recentlyMergedKeys
    mocks.getQueue.mockReturnValue([])
    await act(async () => {
      vi.advanceTimersByTime(1100)
      await Promise.resolve()
    })

    // Task enters and leaves again -> hits `missing.length === 0` branch on recentlyMergedKeys!
    mocks.getQueue.mockReturnValue([taskA])
    await act(async () => {
      vi.advanceTimersByTime(1100)
      await Promise.resolve()
    })
    mocks.getQueue.mockReturnValue([])
    await act(async () => {
      vi.advanceTimersByTime(1100)
      await Promise.resolve()
    })

    // Hide again -> stops polling
    Object.defineProperty(document, "hidden", { value: true, configurable: true })
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
  })

  it("covers ReferenceMention portal positioning (above & below), hover, unknown kind, and miss score", async () => {
    vi.useFakeTimers()
    useWikiStore.setState({ project: { id: "p1", name: "Demo", path: "C:/books/demo" } as never })
    mocks.loadAllReferenceCandidates.mockResolvedValue([
      { id: "c1", name: "林风", kind: "character", aliases: ["阿风"] },
      { id: "c2", name: "林间", kind: "mystery_kind" },
      { id: "c3", name: "无关项", kind: "setting" },
    ])

    let mockTop = 300
    const origRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        x: 20, y: mockTop, top: mockTop, bottom: mockTop + 30,
        left: 20, right: 420, width: 400, height: 30, toJSON: () => ({}),
      } as DOMRect
    }

    try {
      const ref = createRef<ReferenceMentionHandle>()
      const onSelectMention = vi.fn()
      const onRemoveToken = vi.fn()
      render(
        <ReferenceMention
          ref={ref}
          value="请检查 @林"
          onSelectMention={onSelectMention}
          onRemoveToken={onRemoveToken}
        />,
      )
      await act(async () => {
        vi.advanceTimersByTime(350)
        await Promise.resolve()
      })
      const listbox = screen.getByTestId("reference-mention-listbox")
      expect(listbox.style.bottom).not.toBe("")

      // Hover second option (hits onMouseEnter & unknown kind fallback)
      const options = screen.getAllByRole("option")
      expect(options).toHaveLength(2) // c3 scored 0 and was filtered out
      fireEvent.mouseEnter(options[1]!)
      expect(options[1]).toHaveAttribute("aria-selected", "true")

      // Resize with top < 180 -> places below
      mockTop = 40
      act(() => {
        window.dispatchEvent(new Event("resize"))
      })
      expect(screen.getByTestId("reference-mention-listbox").style.top).not.toBe("")

      // Keyboard navigation
      act(() => {
        ref.current?.handleKeyDown({ key: "ArrowDown", preventDefault: vi.fn() } as never)
        ref.current?.handleKeyDown({ key: "ArrowUp", preventDefault: vi.fn() } as never)
        ref.current?.handleKeyDown({ key: "Enter", shiftKey: false, preventDefault: vi.fn() } as never)
      })
      expect(onSelectMention).toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect
    }
  })

  it("covers NovelBaseSettingsSection workflow overrides, rapid mode superseding, genre select, and dismiss catch", async () => {
    mocks.discardedNotice = { key: "proj1", value: "legacy-writer-model" }
    useWikiStore.setState({
      project: { id: "p1", name: "Demo", path: "C:/books/demo" } as never,
      aiWorkflowMode: "standard",
    })
    mocks.loadWorkflowConfig.mockResolvedValueOnce({
      workflowModeOverride: "strict",
      stageSettings: { consensusEnabled: false, literaryPolishAfterGate: true },
    })

    const updateNovelConfig = vi.fn(async () => {})
    const setDraft = vi.fn()
    const draft = {
      maxHistoryMessages: 8,
      aiWorkflowMode: "standard",
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        l9AutoLiftEnabled: true,
        contextTokenBudget: 0,
      },
    } as never

    const origSetItem = Storage.prototype.setItem
    Storage.prototype.setItem = () => { throw new Error("private mode") }
    try {
      render(
        <NovelBaseSettingsSection
          draft={draft}
          setDraft={setDraft}
          updateNovelConfig={updateNovelConfig}
        />,
      )
      await waitFor(() => {
        expect(screen.getByTestId("novel-workflow-override-notice")).toBeInTheDocument()
      })
      fireEvent.click(screen.getByTestId("novel-open-workflow-editor"))
      fireEvent.click(screen.getByTestId("novel-writing-model-discarded-notice-dismiss"))

      // Genre select (valid non-general option -> "general" -> undefined)
      const select = screen.getByTestId("novel-genre-select") as HTMLSelectElement
      const nonGeneralOpt = Array.from(select.options).find((o) => o.value && o.value !== "general")!.value
      fireEvent.change(select, { target: { value: nonGeneralOpt } })
      fireEvent.change(select, { target: { value: "general" } })
      expect(updateNovelConfig).toHaveBeenCalledWith({ genre: nonGeneralOpt })
      expect(updateNovelConfig).toHaveBeenCalledWith({ genre: undefined })

      // Rapid clicks: flush first click into in-flight save, then supersede with second click that rejects
      let releaseFirst: (() => void) | undefined
      mocks.saveAiWorkflowMode
        .mockImplementationOnce(() => new Promise<void>((r) => { releaseFirst = r }))
        .mockRejectedValueOnce(new Error("save boom"))
      fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-fast"))
      await act(async () => {
        await Promise.resolve()
      })
      fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-strict"))
      await act(async () => {
        releaseFirst?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      await waitFor(() => {
        expect(mocks.toastError).toHaveBeenCalled()
      })
      // Synchronous double click exercises pre-save seq !== saveSeqRef.current skip
      mocks.saveAiWorkflowMode.mockResolvedValueOnce(undefined)
      fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-fast"))
      fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-standard"))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
    } finally {
      Storage.prototype.setItem = origSetItem
    }

    // Second render: loadWorkflowConfig rejects + consensusEnabled: true, literaryPolishAfterGate: false
    cleanup()
    mocks.loadWorkflowConfig.mockRejectedValueOnce(new Error("cfg read fail"))
    render(
      <NovelBaseSettingsSection
        draft={draft}
        setDraft={setDraft}
        updateNovelConfig={updateNovelConfig}
      />,
    )
    await act(async () => { await Promise.resolve() })
    cleanup()

    mocks.loadWorkflowConfig.mockResolvedValueOnce({
      workflowModeOverride: null,
      stageSettings: { consensusEnabled: true, literaryPolishAfterGate: false },
    })
    render(
      <NovelBaseSettingsSection
        draft={draft}
        setDraft={setDraft}
        updateNovelConfig={updateNovelConfig}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("novel-workflow-override-notice")).toBeInTheDocument()
    })
  })

  it("covers MonacoDiffEditor empty state, long-line fallback, >80 replace budget, unified view, edit & prop sync", () => {
    const { rerender } = render(<MonacoDiffEditor original="" modified="" />)
    expect(screen.getByTestId("diff-empty-state")).toBeInTheDocument()

    // >2000 char replaced line + >82 replaced lines to hit both inline fallbacks and chapter budget cap
    const longA = "A".repeat(2100)
    const longB = "B".repeat(2100)
    const manyA = [longA, ...Array.from({ length: 85 }, (_, i) => `old-${i}`), "", "same"].join("\n")
    const manyB = [longB, ...Array.from({ length: 85 }, (_, i) => `new-${i}`), "extra-only", "same"].join("\n")
    const onModifiedChange = vi.fn()
    rerender(
      <MonacoDiffEditor
        original={manyA}
        modified={manyB}
        language="json"
        readOnly={false}
        onModifiedChange={onModifiedChange}
      />,
    )

    fireEvent.click(screen.getByTestId("diff-view-unified"))
    expect(screen.getByTestId("lightweight-diff-editor")).toHaveAttribute("data-view-mode", "unified")

    fireEvent.click(screen.getByTestId("diff-edit-toggle"))
    fireEvent.change(screen.getByTestId("diff-modified-textarea"), { target: { value: "edited" } })
    expect(onModifiedChange).toHaveBeenCalledWith("edited")

    fireEvent.click(screen.getByTestId("diff-edit-toggle"))
    rerender(<MonacoDiffEditor original="x" modified="y\nz" readOnly />)
    act(() => {
      document.documentElement.classList.add("dark")
    })
    document.documentElement.classList.remove("dark")
  })
})
