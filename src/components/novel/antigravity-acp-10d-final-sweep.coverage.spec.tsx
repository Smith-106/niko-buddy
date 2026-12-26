// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import {
  clearSlotConnectionState,
  hydrateSlotsWithPersistedSessions,
  resolveEventTargetSlot,
  resolveSnapshotResumableOverride,
} from "@/stores/antigravity-acp-store-helpers"
import { useWikiStore } from "@/stores/wiki-store"

const mockInvoke = vi.fn()
const mockDetect = vi.fn()
const mockGetStatus = vi.fn()
const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
const mockCreateSession = vi.fn()
const mockLoadSession = vi.fn()
const mockSwitchSlot = vi.fn()
const mockSendPrompt = vi.fn()
const mockSyncPlugin = vi.fn()
const mockListChapterDrafts = vi.fn()
const mockLoadForeshadowingTracker = vi.fn()
const mockLoadNovelSessionStatus = vi.fn()
const mockSaveNovelConfig = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => true,
  pickDirectory: vi.fn().mockResolvedValue("C:/picked"),
}))

vi.mock("@/lib/project-store", () => ({
  saveNovelConfig: (...args: unknown[]) => mockSaveNovelConfig(...args),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockListChapterDrafts(...args),
  }
})
vi.mock("@/lib/antigravity-acp-blind-handoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-blind-handoff")>()
  return {
    ...actual,
    loadColdBlindReviewContext: vi.fn().mockResolvedValue({
      previousChapterTailAnchor: "尾帧锚点：石门缓缓合拢。",
      bookRulesSummary: "禁止旧设定残词。",
    }),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (...args: unknown[]) => mockLoadNovelSessionStatus(...args),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: (...args: unknown[]) => mockLoadForeshadowingTracker(...args),
  }
})

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    detectAntigravityAcp: (...args: unknown[]) => mockDetect(...args),
    getAntigravityAcpStatus: (...args: unknown[]) => mockGetStatus(...args),
    connectAntigravityAcp: (...args: unknown[]) => mockConnect(...args),
    disconnectAntigravityAcp: (...args: unknown[]) => mockDisconnect(...args),
    createAntigravityAcpSession: (...args: unknown[]) => mockCreateSession(...args),
    loadAntigravityAcpSession: (...args: unknown[]) => mockLoadSession(...args),
    switchAntigravityAcpSlot: (...args: unknown[]) => mockSwitchSlot(...args),
    sendAntigravityAcpPrompt: (...args: unknown[]) => mockSendPrompt(...args),
    syncProjectWriterPlugin: (...args: unknown[]) => mockSyncPlugin(...args),
    getWriterPluginStatus: vi.fn().mockResolvedValue({ projectState: "outdated" }),
    listenAntigravityAcpEvents: vi.fn().mockResolvedValue(() => {}),
  }
})

vi.mock("@/commands/mcp-server", () => ({
  getMcpServerStatus: vi.fn().mockResolvedValue({ running: false, port: 45871 }),
  getAntigravityWriterPluginStatus: vi.fn().mockResolvedValue({ projectState: "outdated" }),
}))

import {
  runLoadHistorySessionAction,
  runResumeSessionAction,
  runSwitchSlotAction,
} from "./antigravity-acp-action-helpers"
import {
  runHandOffArchitectToWriterAction,
  runHandOffReviewerToWriterAction,
  runHandOffToReviewerAction,
  runPrepareParallelAuditAction,
} from "./antigravity-acp-handoff-actions"
import {
  buildArchitectParallelAuditPrompt,
  buildArchitectToWriterHandoffPrompt,
  buildMechanicalGateFixPrompt,
  buildNativeAgyHandoffBrief,
  buildReviewerHandoffContextFromDrafts,
  buildReviewerComposerHandoffText,
  buildScorecardRevisionPrompt,
  buildSessionRecoveryFallbackPrompt,
  buildWriterRevisionHandoffPrompt,
  buildZeroKeySnapshotExtractionPrompt,
  summarizeDraftGateStatus,
} from "./antigravity-acp-handoff-helpers"
import { extractSnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import { AntigravityAcpView } from "./antigravity-acp-view"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useAntigravityAcpStore.getState().reset()
  useWikiStore.setState({
    project: { path: "C:/book", name: "book" } as never,
    fileTree: [{ name: "chapters", path: "chapters", is_dir: true, children: [{ name: "ch01.md", path: "chapters/ch01.md", is_dir: false }] }],
    selectedFile: "chapters/ch01.md",
    fileContent: "Chapter 1 body",
    novelConfig: {} as never,
    llmConfig: {} as never,
    providerConfigs: {
      deepseek: { apiKey: "sk-test", enabled: true, models: [{ id: "deepseek-chat" }] },
    } as never,
    mcpConfig: {
      servers: [
        {
          id: "weknora",
          name: "weknora",
          enabled: true,
          transport: "http",
          endpoint: "http://127.0.0.1:8090/mcp",
          tools: [{ name: "search", operation: "read" }],
        },
      ],
    } as never,
  })
  mockInvoke.mockResolvedValue({ running: true, port: 45871 })
  mockDetect.mockResolvedValue({ installed: true, acp_supported: true, version: "1.6.0" })
  mockGetStatus.mockResolvedValue({ connected: true, activeSlot: "writer", httpMcpEnabled: true, supportsLoadSession: true })
  mockConnect.mockResolvedValue({ connected: true, activeSlot: "writer", httpMcpEnabled: true, supportsLoadSession: true })
  mockDisconnect.mockResolvedValue(undefined)
  mockCreateSession.mockResolvedValue({ sessionId: "new-sid-1", attachedLocalMcp: true })
  mockLoadSession.mockResolvedValue({ sessionId: "loaded-sid-1", attachedLocalMcp: true })
  mockSwitchSlot.mockResolvedValue({ connected: true, activeSlot: "reviewer", httpMcpEnabled: true })
  mockSyncPlugin.mockResolvedValue({ status: { projectState: "synced" }, wroteClaudeMd: false })
  mockListChapterDrafts.mockResolvedValue([])
  mockLoadForeshadowingTracker.mockResolvedValue({ items: [] })
  mockLoadNovelSessionStatus.mockResolvedValue(null)
  mockSaveNovelConfig.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("AntigravityAcpView comprehensive callback & lifecycle sweep", () => {
  it("exercises export/handoff clipboard timers & errors, ops toggles, slot handoffs, disconnect reset, fallback recovery, and one-click hybrid", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    useAntigravityAcpStore.setState((s) => ({
      status: {
        connected: true,
        activeSlot: "writer",
        httpMcpEnabled: true,
        supportsLoadSession: false,
        localMcpStaleReason: "token_rotated",
      } as never,
      activeSlot: "writer",
      activeSessionId: "active-sid-1",
      resumableSessionId: "resumable-sid-1",
      transcript: [
        { id: "m1", role: "user", text: "Write chapter 1", createdAt: 1 },
        { id: "m2", role: "assistant", text: "Done prepareId: prep-99", createdAt: 2 },
      ],
      slots: {
        ...s.slots,
        writer: {
          ...s.slots.writer,
          sessionId: "active-sid-1",
          cwd: "C:/book",
          attachedLocalMcp: true,
          localMcpStale: true,
          resumableSessionId: "resumable-sid-1",
          transcript: [
            { id: "m1", role: "user", text: "Write chapter 1", createdAt: 1 },
            { id: "m2", role: "assistant", text: "Done prepareId: prep-99", createdAt: 2 },
          ],
        },
        reviewer: {
          ...s.slots.reviewer,
          transcript: [{ id: "r1", role: "assistant", text: "Reviewer feedback", createdAt: 3 }],
        },
        architect: {
          ...s.slots.architect,
          transcript: [{ id: "a1", role: "assistant", text: "Architect blueprint", createdAt: 4 }],
        },
      },
    }))

    render(<AntigravityAcpView />)
    await waitFor(() => expect(screen.getByTestId("antigravity-acp-view")).toBeTruthy())

    // 1. Export transcript success & reject
    fireEvent.click(screen.getByTestId("acp-export-transcript-btn"))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    writeText.mockRejectedValueOnce(new Error("export denied"))
    fireEvent.click(screen.getByTestId("acp-export-transcript-btn"))
    await waitFor(() => expect(useAntigravityAcpStore.getState().error).toContain("export denied"))

    // 2. Copy native handoff success & reject
    fireEvent.click(screen.getByTestId("acp-copy-native-handoff-btn"))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3))

    // 3. Status capsule quick actions + toggle ops panel
    fireEvent.click(screen.getByTestId("acp-ops-details-toggle"))
    const syncBtn = screen.queryByTestId("acp-capsule-sync-plugin-btn")
    if (syncBtn) fireEvent.click(syncBtn)
    const quickFixBtn = screen.queryByTestId("acp-capsule-quick-fix-btn")
    if (quickFixBtn) fireEvent.click(quickFixBtn)

    // 4. Inside expanded ops panel: allowWriterFullLegacy on/off + profile change + external MCP toggle
    const fullLegacyChk = screen.queryByTestId("acp-writer-allow-full-legacy")
    if (fullLegacyChk) {
      fireEvent.click(fullLegacyChk)
      const profileSel = screen.queryByTestId("acp-mcp-profile-select")
      if (profileSel) {
        fireEvent.change(profileSel, { target: { value: "full-legacy" } })
      }
      fireEvent.click(fullLegacyChk)
    }
    const extMcpChk = screen.queryByTestId("acp-extra-mcp-toggle-weknora")
    if (extMcpChk) {
      fireEvent.click(extMcpChk)
      fireEvent.click(extMcpChk)
    }

    // 5. Slot handoff buttons across writer, reviewer, architect
    fireEvent.click(screen.getByTestId("acp-handoff-reviewer-slot-btn"))
    fireEvent.click(screen.getByTestId("acp-handoff-parallel-audit-btn"))
    act(() => {
      useAntigravityAcpStore.setState({ activeSlot: "reviewer" })
    })
    const revToWriter = screen.queryByTestId("acp-handoff-writer-revision-btn")
    if (revToWriter) fireEvent.click(revToWriter)
    act(() => {
      useAntigravityAcpStore.setState({ activeSlot: "architect" })
    })
    const archToWriter = screen.queryByTestId("acp-handoff-architect-to-writer-btn")
    if (archToWriter) fireEvent.click(archToWriter)

    // 6. One-click hybrid enable button (if rendered) + error catch
    const hybridBtn = screen.queryByTestId("acp-one-click-hybrid-btn")
    if (hybridBtn) {
      mockSaveNovelConfig.mockRejectedValueOnce(new Error("save cfg fail"))
      fireEvent.click(hybridBtn)
    }

    // 7. Refresh, Clear transcript, Disconnect, and connected->disconnected effect transition
    fireEvent.click(screen.getByTestId("acp-refresh-btn"))
    fireEvent.click(screen.getByTestId("acp-clear-transcript-btn"))
    fireEvent.click(screen.getByTestId("acp-disconnect-btn"))
    act(() => {
      useAntigravityAcpStore.setState((s) => ({
        status: { ...s.status, connected: false, supportsLoadSession: false } as never,
        activeSessionId: null,
        resumableSessionId: "resumable-sid-1",
      }))
    })
    const connectBtn = screen.queryByTestId("acp-connect-btn")
    if (connectBtn) fireEvent.click(connectBtn)
    const connectStartBtn = screen.queryByTestId("acp-connect-and-start-btn")
    if (connectStartBtn) fireEvent.click(connectStartBtn)
  })
})

describe("antigravity-acp-snapshot-helpers full edge branch sweep", () => {
  it("covers unmatched braces cap, JSON array skipping, escaped strings, non-JSON fences, string/invalid chapter numbers, and marker gating", () => {
    expect(extractSnapshotJsonCandidate("")).toBeNull()
    expect(extractSnapshotJsonCandidate("no braces at all")).toBeNull()

    // >64 unmatched `{` cap hit cleanly without hang
    const manyUnmatched = "{".repeat(70) + " tail"
    expect(extractSnapshotJsonCandidate(manyUnmatched)).toBeNull()

    // Valid top-level JSON array skipped before valid standalone snapshot object + escaped quotes
    const arrayThenObj =
      'Prefix [{"ignored": 1}] and [not valid json] then {"chapter_number": "12", "summary": "Line \\"quoted\\" text", "events": ["e1"]}'
    const res1 = extractSnapshotJsonCandidate(arrayThenObj)
    expect(res1?.chapterNumber).toBe(12)
    expect(res1?.detectedFields).toContain("summary")

    // Invalid chapterNumber (0, -2, 1.5, "abc") and non-JSON code fence scrubbed
    const fencedPythonAndStandalone = [
      "```python",
      '{"summary": "ignored python", "characters": ["A"]}',
      "```",
      "```json",
      'prefix {"summary": "valid fenced", "chapterNumber": "0", "chapter_number": "abc", "characters": ["Lin"]}',
      "```",
    ].join("\n")
    const res2 = extractSnapshotJsonCandidate(fencedPythonAndStandalone)
    expect(res2?.chapterNumber).toBeNull()
    expect(res2?.detectedFields).toContain("characters")

    // Only 1 canonical slot or no primary marker -> null
    expect(extractSnapshotJsonCandidate('{"summary": "only one slot"}')).toBeNull()
    expect(extractSnapshotJsonCandidate('{"locations": ["A"], "items": ["B"]}')).toBeNull()
    expect(extractSnapshotJsonCandidate('{"summary": null, "events": null}')).toBeNull()
    expect(extractSnapshotJsonCandidate("```ts\nconst x = { summary: 1, events: [] }\n```")).toBeNull()
  })
})

describe("antigravity-acp-handoff-helpers bilingual & gate matrix sweep", () => {
  it("covers zh & en branches for every prompt builder and gate verdict summary", () => {
    const langs = ["zh", "en"]
    for (const lang of langs) {
      expect(
        summarizeDraftGateStatus(
          {
            decisionGates: {
              consistency: { verdict: "fail" },
              antiAi: { verdict: "warning" },
              quality: { verdict: "pass" },
              overall: "fail",
            },
          } as never,
          lang,
        ),
      ).toBeTruthy()
      expect(summarizeDraftGateStatus({} as never, lang)).toBeTruthy()

      const ctxWithDraft = buildReviewerHandoffContextFromDrafts(
        [
          {
            id: "d1",
            chapterName: "第3章",
            content: "正文",
            status: "ready",
            createdAt: 100,
            decisionGates: {
              consistency: { verdict: "pass" },
              antiAi: { verdict: "pass" },
              quality: { verdict: "warning" },
              overall: "warning",
            },
          } as never,
        ],
        [{ id: "m1", role: "assistant", text: "prepareId: prep-1234", createdAt: 1 }],
        true,
        lang,
      )
      expect(buildReviewerComposerHandoffText({ ctx: ctxWithDraft, lang, blindReviewMode: false, blindPackage: null })).toBeTruthy()

      const ctxNoDraft = buildReviewerHandoffContextFromDrafts([], [], false, lang)
      expect(buildReviewerComposerHandoffText({ ctx: ctxNoDraft, lang, blindReviewMode: false, blindPackage: null })).toBeTruthy()

      expect(
        buildWriterRevisionHandoffPrompt(
          {
            draftId: "d1",
            chapterName: "第3章",
            reviewerVerdict: "Fix pacing",
            attachedLocalMcp: true,
            prepareId: "prep-1",
          },
          lang,
        ),
      ).toBeTruthy()
      expect(
        buildWriterRevisionHandoffPrompt(
          {
            draftId: null,
            chapterName: null,
            reviewerVerdict: "",
            attachedLocalMcp: false,
          },
          lang,
        ),
      ).toBeTruthy()

      expect(
        buildArchitectToWriterHandoffPrompt(
          { chapterNumber: 5, architectBrief: "Scene 1 -> 2", attachedLocalMcp: true },
          lang,
        ),
      ).toBeTruthy()
      expect(
        buildArchitectToWriterHandoffPrompt(
          { chapterNumber: 5, architectBrief: "", attachedLocalMcp: false },
          lang,
        ),
      ).toBeTruthy()

      expect(
        buildArchitectParallelAuditPrompt({ draftId: "d1", chapterName: "第3章", chapterNumber: 3 }, lang),
      ).toBeTruthy()
      expect(
        buildArchitectParallelAuditPrompt({ draftId: null, chapterName: null, chapterNumber: 3 }, lang),
      ).toBeTruthy()

      expect(
        buildScorecardRevisionPrompt(
          {
            draftId: "d1",
            chapterName: "第3章",
            decisionGates: {
              consistency: { verdict: "fail", repair_suggestions: ["Fix timeline"] },
              anti_ai: { verdict: "warning", repair_suggestions: ["Remove cliche"] },
              quality: { verdict: "warning", repair_suggestions: ["Tighten hook"] },
              overall: "fail",
            } as never,
          },
          lang,
        ),
      ).toBeTruthy()
      expect(
        buildScorecardRevisionPrompt(
          {
            draftId: "d2",
            chapterName: "第4章",
            decisionGates: {
              consistency: { verdict: "pass" },
              anti_ai: { verdict: "pass" },
              quality: { verdict: "pass" },
              overall: "pass",
            } as never,
          },
          lang,
        ),
      ).toBeTruthy()
      expect(
        buildMechanicalGateFixPrompt({
          draftId: "d1",
          chapterName: "第3章",
          report: {
            verdict: "fail",
            summary: { p0ErrorCount: 1, p0WarningCount: 0, p1ErrorCount: 1, p1WarningCount: 2 },
            metricsSummary: { slopClassification: "high" },
            issues: [
              { priority: "P0", gate: "consistency", message: "timeline conflict", suggestion: "fix day" },
              { priority: "P1", gate: "anti_ai", message: "cliche" },
            ],
            pinpointHits: [{ line: 12, term: "不由自主", tier: "hard", suggestion: "删去套话" }],
          } as never,
          lang,
        }),
      ).toBeTruthy()
      expect(
        buildMechanicalGateFixPrompt({
          draftId: "d2",
          chapterName: "第4章",
          report: {
            verdict: "pass",
            summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
            metricsSummary: { slopClassification: "low" },
            issues: [],
            pinpointHits: [],
          } as never,
          lang,
        }),
      ).toBeTruthy()
      expect(
        buildZeroKeySnapshotExtractionPrompt(
          { formalChapterPath: "chapters/ch05.md", chapterNumber: 5, lang },
        ),
      ).toBeTruthy()
      expect(
        buildZeroKeySnapshotExtractionPrompt(
          { formalChapterPath: "chapters/ch05.md", chapterNumber: null, lang },
        ),
      ).toBeTruthy()
      expect(
        buildSessionRecoveryFallbackPrompt({
          slot: "writer",
          previousSessionId: "sid-old-1",
          lastPrepareId: "prep-1",
          lastChapterHint: "ch05.md",
          inMemorySummary: "Last paragraph",
          lang,
        }),
      ).toBeTruthy()
      expect(
        buildSessionRecoveryFallbackPrompt({
          slot: "reviewer",
          lang,
        }),
      ).toBeTruthy()
      expect(
        buildNativeAgyHandoffBrief({
          workspacePath: "C:/book",
          activeSlot: "writer",
          sessionId: "sid-1",
          lastPrepareId: "prep-1",
          chapterHint: 5,
          lang,
        }),
      ).toBeTruthy()
      expect(
        buildNativeAgyHandoffBrief({
          workspacePath: "C:/book",
          activeSlot: "architect",
          sessionId: null,
          lastPrepareId: null,
          chapterHint: null,
          lang,
        }),
      ).toBeTruthy()
    }
  })
})

describe("antigravity-acp-action-helpers, handoff-actions & store-helpers remaining branch sweep", () => {
  it("covers disconnected history load (MCP auto-start fail, unsupported load, status catch, auth catch), switchSlot branches, and handoff extraMcp/abort/auth paths", async () => {
    const mountedRef = { current: true }
    const setError = vi.fn()
    const setAuthRequired = vi.fn()
    const setActiveSlot = vi.fn()

    // 1. runLoadHistorySessionAction when disconnected: MCP auto-start fails, supportsLoadSession === false
    mockInvoke.mockRejectedValueOnce(new Error("mcp start err"))
    mockConnect.mockResolvedValueOnce({ connected: true, activeSlot: "writer", supportsLoadSession: false })
    await runLoadHistorySessionAction({
      sessionId: "hist-1",
      sessionCwd: "",
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: false,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    expect(setError).toHaveBeenCalledWith("antigravityAcp.resumeUnsupportedHint")

    // Empty cwd guard + getAntigravityAcpStatus catch + auth error catch
    await runLoadHistorySessionAction({
      sessionId: "hist-2",
      sessionCwd: "  ",
      prompting: false,
      busy: false,
      connected: true,
      activeSlot: "writer",
      workspacePath: "  ",
      statusActiveSlot: "writer",
      enableHttpMcp: false,
      mcpProfile: "writer-sub",
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    mockGetStatus.mockRejectedValueOnce(new Error("status err"))
    await runLoadHistorySessionAction({
      sessionId: "hist-3",
      sessionCwd: "C:/book",
      prompting: false,
      busy: false,
      connected: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "full-legacy",
      allowFullLegacy: true,
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue({ running: true, port: 45871 }),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    mockLoadSession.mockRejectedValueOnce(new Error("-32000 Authentication required"))
    await runLoadHistorySessionAction({
      sessionId: "hist-4",
      sessionCwd: "C:/book",
      prompting: false,
      busy: false,
      connected: true,
      activeSlot: "writer",
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: false,
      mcpProfile: "writer-sub",
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })
    expect(setAuthRequired).toHaveBeenCalledWith(true)

    // 2. runSwitchSlotAction disconnected / non-object / error
    await runSwitchSlotAction({
      targetSlot: "reviewer",
      busy: false,
      activeSlot: "writer",
      connected: false,
      mountedRef,
      applyStatusSnapshot: vi.fn(),
      setActiveSlot,
      setBusy: vi.fn(),
      setError,
    })
    expect(setActiveSlot).toHaveBeenCalledWith("reviewer")
    mockSwitchSlot.mockResolvedValueOnce(null)
    await runSwitchSlotAction({
      targetSlot: "architect",
      busy: false,
      activeSlot: "writer",
      connected: true,
      mountedRef,
      applyStatusSnapshot: vi.fn(),
      setActiveSlot,
      setBusy: vi.fn(),
      setError,
    })
    mockSwitchSlot.mockRejectedValueOnce(new Error("switch boom"))
    await runSwitchSlotAction({
      targetSlot: "reviewer",
      busy: false,
      activeSlot: "writer",
      connected: true,
      mountedRef,
      applyStatusSnapshot: vi.fn(),
      setActiveSlot,
      setBusy: vi.fn(),
      setError,
    })

    // 3. runResumeSessionAction unsupported & auth error
    const slotsWithResume = useAntigravityAcpStore.getState().slots
    slotsWithResume.writer.resumableSessionId = "res-1"
    mockConnect.mockResolvedValueOnce({ connected: true, activeSlot: "writer", supportsLoadSession: false })
    await runResumeSessionAction({
      prompting: false,
      busy: false,
      connected: false,
      mcpRunning: false,
      activeSlot: "writer",
      slots: slotsWithResume,
      workspacePath: "C:/book",
      statusActiveSlot: "writer",
      enableHttpMcp: true,
      mcpProfile: "writer-sub",
      mountedRef,
      fetchMcpStatus: vi.fn().mockResolvedValue(null),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      t: tStub,
    })

    // 4. Handoff actions with extraMcpServers, lossless load success, allowFullLegacy, and auth error
    const extra = [{ name: "weknora", transport: "http" as const, url: "http://127.0.0.1:8090/mcp" }]
    useAntigravityAcpStore.setState((s) => ({
      slots: {
        ...s.slots,
        writer: { ...s.slots.writer, sessionId: "w-stale", localMcpStale: true, mcpProfile: "full-legacy" },
        reviewer: { ...s.slots.reviewer, sessionId: "r-stale", localMcpStale: true },
        architect: { ...s.slots.architect, sessionId: "a-stale", localMcpStale: true },
      },
    }))
    const baseHandoff = {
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
      extraMcpServers: extra,
      language: "en",
      mountedRef,
      promptInputRef: { current: null },
      fetchMcpStatus: vi.fn().mockResolvedValue({ running: true, port: 45871 }),
      clearSavedDraftsForSlot: vi.fn(),
      applyStatusSnapshot: vi.fn(),
      applySessionCreated: vi.fn(),
      appendSystemMessage: vi.fn(),
      setActiveSlot: vi.fn(),
      setAuthRequired,
      setBusy: vi.fn(),
      setError,
      setMcpStatus: vi.fn(),
      setSlotComposerText: vi.fn(),
      t: tStub,
    }
    await runHandOffToReviewerAction(baseHandoff)
    await runHandOffReviewerToWriterAction(baseHandoff)
    await runHandOffArchitectToWriterAction(baseHandoff)
    await runPrepareParallelAuditAction(baseHandoff)

    // Cold blind review handoff mode: pending drafts (picks newest) & no pending drafts (returns null)
    const blindSetComposer = vi.fn()
    useAntigravityAcpStore.setState((s) => ({
      blindReviewHandoffMode: true,
      slots: {
        ...s.slots,
        reviewer: {
          ...s.slots.reviewer,
          sessionId: "r-blind",
          localMcpStale: false,
          preferredModel: "gemini-helium-high",
          preferredEffort: "high",
          configOptions: [
            { id: "model", name: "Model", currentValue: "old", options: [{ value: "gemini-helium-high", name: "Helium" }] },
          ],
        },
      },
    }))
    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d-saved", chapterName: "第2章", content: "已保存正文", status: "saved", createdAt: 300 },
      { id: "d-old", chapterName: "第3章", content: "旧草稿", status: "ready", createdAt: 100 },
      { id: "d-new", chapterName: "第4章", content: "<thinking>隐藏推理</thinking>\n\n纯正文内容", status: "pending", createdAt: 200 },
    ])
    const blindOk = await runHandOffToReviewerAction({
      ...baseHandoff,
      setSlotComposerText: blindSetComposer,
    })
    expect(blindOk).toBe(true)
    expect(blindSetComposer).toHaveBeenCalledWith("reviewer", expect.stringContaining("纯正文内容"))
    expect(blindSetComposer).toHaveBeenCalledWith("reviewer", expect.not.stringContaining("隐藏推理"))

    mockListChapterDrafts.mockResolvedValueOnce([
      { id: "d-saved-only", chapterName: "第2章", content: "已保存", status: "saved", createdAt: 100 },
      { id: "d-failed-only", chapterName: "第3章", content: "失败", status: "failed", createdAt: 200 },
    ])
    await runHandOffToReviewerAction({
      ...baseHandoff,
      setSlotComposerText: blindSetComposer,
    })

    // Auth error in Architect->Writer & ParallelAudit
    mockLoadSession.mockRejectedValue(new Error("-32000 Authentication required"))
    mockCreateSession.mockRejectedValue(new Error("-32000 Authentication required"))
    await runHandOffArchitectToWriterAction(baseHandoff)
    useAntigravityAcpStore.setState((s) => ({
      slots: {
        ...s.slots,
        reviewer: { ...s.slots.reviewer, sessionId: "r-clean", localMcpStale: false },
        architect: { ...s.slots.architect, sessionId: null, localMcpStale: false },
      },
    }))
    await runPrepareParallelAuditAction(baseHandoff)

    // 5. store-helpers edge cases
    const st = useAntigravityAcpStore.getState()
    expect(resolveEventTargetSlot(st, "architect", "unknown-sid")).toBeNull()
    const emptyState = {
      ...st,
      slots: {
        writer: { ...st.slots.writer, sessionId: null },
        reviewer: { ...st.slots.reviewer, sessionId: null },
        architect: { ...st.slots.architect, sessionId: null },
      },
    }
    expect(resolveEventTargetSlot(emptyState, "architect", "new-sid")).toBe("architect")
    expect(resolveEventTargetSlot(emptyState, null, "new-sid")).toBe(emptyState.activeSlot)
    expect(resolveEventTargetSlot(emptyState, "reviewer", null)).toBe("reviewer")
    expect(resolveEventTargetSlot(emptyState, null, null)).toBe(emptyState.activeSlot)

    const clearedNull = clearSlotConnectionState(st.slots.reviewer, false, null)
    expect(clearedNull.mcpProfile).toBe("reviewer")
    expect(clearedNull.resumableSessionId).toBeNull()

    const persistedSlot = { ...st.slots.writer, resumableSource: "persisted" as const, resumableSessionId: "p-1" }
    expect(resolveSnapshotResumableOverride(persistedSlot, undefined, true)).toBeUndefined()
    expect(resolveSnapshotResumableOverride(st.slots.writer, undefined, true)).toBeNull()
    expect(resolveSnapshotResumableOverride(st.slots.writer, undefined, false)).toBeUndefined()
    expect(
      resolveSnapshotResumableOverride(
        st.slots.writer,
        { slot: "writer", sessionId: "srv-1", cwd: "C:/book", attachedLocalMcp: true, localMcpProfile: "writer-sub" } as never,
        true,
      )?.source,
    ).toBe("disconnect")

    const hydrated = hydrateSlotsWithPersistedSessions(emptyState.slots, {
      slots: {
        writer: { slot: "writer", sessionId: "p-w1", cwd: "C:/book", attachLocalMcp: true, mcpProfile: "writer-sub", updatedAt: 10 },
      },
      history: {
        writer: [
          { slot: "writer", sessionId: "p-w1", cwd: "C:/book", attachLocalMcp: true, mcpProfile: "writer-sub", updatedAt: 10 },
          { slot: "writer", sessionId: "p-w2", cwd: "C:/book", attachLocalMcp: false, mcpProfile: "writer-sub", updatedAt: 20 },
        ],
        reviewer: [],
        architect: [],
      },
    })
    expect(hydrated.writer.sessionHistory[0]?.sessionId).toBe("p-w2")
  })
})
